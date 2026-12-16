"""Plain HTTP for the politician-profile adapters.

Every government source is fetched through this one client so that the
rules live in one place: identify ourselves, pace each host, retry
transient failures (5xx, 429, timeouts, connection resets) with
backoff, and hash every body so a record can name the exact bytes it
came from. Bodies are optionally archived to GCS, content-addressed
(`politicians/<source_key>/<sha256>`), so re-archiving the same file is
a no-op.

Big files (Alberta's 126 MB expense CSV, the Elections Canada archive)
go to a temporary file via `download`, never into memory whole.

Tests implement `HttpClient` with canned bodies instead of patching.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json as jsonlib
import shutil
import ssl
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

DEFAULT_UA = "MapleQuery-curate/1.0 (+https://maple-query.vercel.app; weekly open-data batch)"
BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)"


class FetchError(RuntimeError):
    """The source could not be fetched after retries (or answered 4xx)."""

    def __init__(self, url: str, status: int | None, message: str) -> None:
        super().__init__(f"{url}: {status or 'no response'} {message}")
        self.url = url
        self.status = status


@dataclass(frozen=True)
class Fetched:
    url: str  # final URL after redirects
    status: int
    body: bytes
    sha256: str
    content_type: str

    def text(self, encoding: str | None = None) -> str:
        if encoding:
            return self.body.decode(encoding, errors="replace")
        for enc in ("utf-8-sig", "cp1252"):
            try:
                return self.body.decode(enc)
            except UnicodeDecodeError:
                continue
        return self.body.decode("latin-1")

    def json(self) -> Any:
        return jsonlib.loads(self.text())


@dataclass(frozen=True)
class Downloaded:
    url: str
    path: Path
    sha256: str
    size: int


@runtime_checkable
class HttpClient(Protocol):
    def get(
        self,
        url: str,
        *,
        params: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Fetched:
        """GET; raises FetchError on 4xx or after retries."""

    def post(
        self,
        url: str,
        *,
        data: Mapping[str, Any] | None = None,
        json: Any = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Fetched:
        """POST a form (`data`) or a JSON body (`json`)."""

    def download(
        self,
        url: str,
        *,
        data: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Downloaded:
        """Stream a (large) body to a temp file; POST when `data` is set."""


class Archiver(Protocol):
    def archive(self, *, key: str, body: bytes | None = None, path: Path | None = None) -> None:
        """Store bytes under `key` unless an object of that name exists."""


def _transient(exc: BaseException) -> bool:
    if isinstance(exc, FetchError):
        return exc.status is None or exc.status == 429 or exc.status >= 500
    return isinstance(exc, (TimeoutError, ConnectionError, urllib.error.URLError))


def sha256_bytes(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


CERTS_DIR = Path(__file__).parent / "certs"


def tls_context() -> ssl.SSLContext:
    """The system trust store plus the intermediates in `certs/`.

    Some government hosts send only their leaf certificate
    (publications.saskatchewan.ca omits DigiCert's "Global G2 TLS RSA
    SHA256 2020 CA1"). Browsers and curl fetch the missing intermediate;
    Python does not. Bundling the public intermediate completes the chain
    to a root already trusted; verification stays on. Each file there was
    checked with `openssl verify` against the certifi roots."""
    ctx = ssl.create_default_context()
    for pem in sorted(CERTS_DIR.glob("*.pem")):
        ctx.load_verify_locations(cafile=str(pem))
    return ctx


class RealHttpClient:
    """urllib with a cookie jar (ASP.NET postbacks need the session),
    per-host pacing and tenacity retries."""

    def __init__(
        self,
        *,
        user_agent: str = DEFAULT_UA,
        timeout_s: float = 60.0,
        min_interval_s: float = 0.5,
        archiver: Archiver | None = None,
        max_archive_bytes: int = 250_000_000,
    ) -> None:
        self._ua = user_agent
        self._timeout = timeout_s
        self._interval = min_interval_s
        self._archiver = archiver
        self._max_archive = max_archive_bytes
        self._last: dict[str, float] = {}
        self._lock = threading.Lock()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
            urllib.request.HTTPSHandler(context=tls_context()),
        )

    # ── pacing ──
    def _pace(self, url: str) -> None:
        host = urllib.parse.urlsplit(url).netloc
        with self._lock:
            wait = self._last.get(host, 0.0) + self._interval - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            self._last[host] = time.monotonic()

    def _request(
        self,
        url: str,
        *,
        params: Mapping[str, Any] | None,
        data: Mapping[str, Any] | None,
        json_body: Any,
        headers: Mapping[str, str] | None,
    ) -> urllib.request.Request:
        if params:
            sep = "&" if "?" in url else "?"
            url = f"{url}{sep}{urllib.parse.urlencode(params, doseq=True)}"
        hdrs = {"User-Agent": self._ua, "Accept": "*/*"}
        hdrs.update(headers or {})
        body: bytes | None = None
        if json_body is not None:
            body = jsonlib.dumps(json_body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        elif data is not None:
            body = urllib.parse.urlencode(data, doseq=True).encode()
            hdrs.setdefault("Content-Type", "application/x-www-form-urlencoded")
        return urllib.request.Request(url, data=body, headers=hdrs, method="POST" if body else "GET")

    @retry(
        retry=retry_if_exception(_transient),
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=2, min=2, max=30),
        reraise=True,
    )
    def _fetch(self, req: urllib.request.Request) -> Fetched:
        self._pace(req.full_url)
        try:
            with self._opener.open(req, timeout=self._timeout) as resp:
                body = resp.read()
                return Fetched(
                    url=resp.geturl(),
                    status=resp.status,
                    body=body,
                    sha256=sha256_bytes(body),
                    content_type=resp.headers.get("Content-Type", ""),
                )
        except urllib.error.HTTPError as exc:
            raise FetchError(req.full_url, exc.code, str(exc.reason)) from exc
        except (TimeoutError, ConnectionError, urllib.error.URLError) as exc:
            raise FetchError(req.full_url, None, str(exc)) from exc

    def _archive(self, key: str | None, *, body: bytes | None = None, path: Path | None = None) -> None:
        if self._archiver is None or key is None:
            return
        size = len(body) if body is not None else (path.stat().st_size if path else 0)
        if size > self._max_archive:
            return
        self._archiver.archive(key=key, body=body, path=path)

    def get(
        self,
        url: str,
        *,
        params: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Fetched:
        got = self._fetch(self._request(url, params=params, data=None, json_body=None, headers=headers))
        self._archive(f"{archive_as}/{got.sha256}" if archive_as else None, body=got.body)
        return got

    def post(
        self,
        url: str,
        *,
        data: Mapping[str, Any] | None = None,
        json: Any = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Fetched:
        got = self._fetch(self._request(url, params=None, data=data, json_body=json, headers=headers))
        self._archive(f"{archive_as}/{got.sha256}" if archive_as else None, body=got.body)
        return got

    @retry(
        retry=retry_if_exception(_transient),
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=2, min=2, max=30),
        reraise=True,
    )
    def download(
        self,
        url: str,
        *,
        data: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        archive_as: str | None = None,
    ) -> Downloaded:
        req = self._request(url, params=None, data=data, json_body=None, headers=headers)
        self._pace(url)
        digest = hashlib.sha256()
        fd, name = tempfile.mkstemp(prefix="curate-", suffix=".bin")
        path = Path(name)
        try:
            with self._opener.open(req, timeout=max(self._timeout, 300)) as resp, open(fd, "wb") as out:
                final = resp.geturl()
                while chunk := resp.read(1 << 20):
                    digest.update(chunk)
                    out.write(chunk)
        except urllib.error.HTTPError as exc:
            path.unlink(missing_ok=True)
            raise FetchError(url, exc.code, str(exc.reason)) from exc
        except (TimeoutError, ConnectionError, urllib.error.URLError) as exc:
            path.unlink(missing_ok=True)
            raise FetchError(url, None, str(exc)) from exc
        sha = digest.hexdigest()
        self._archive(f"{archive_as}/{sha}" if archive_as else None, path=path)
        return Downloaded(url=final, path=path, sha256=sha, size=path.stat().st_size)


class GcsArchiver:
    """Content-addressed archive under gs://<bucket>/politicians/."""

    def __init__(self, *, project_id: str, bucket: str, prefix: str = "politicians") -> None:
        from google.cloud import storage  # type: ignore[attr-defined]

        self._bucket = storage.Client(project=project_id).bucket(bucket)
        self._prefix = prefix.strip("/")

    def archive(self, *, key: str, body: bytes | None = None, path: Path | None = None) -> None:
        blob = self._bucket.blob(f"{self._prefix}/{key}")
        if blob.exists():
            return
        if body is not None:
            blob.upload_from_string(body)
        elif path is not None:
            with path.open("rb") as fh:
                shutil.copyfileobj(fh, blob.open("wb"))
