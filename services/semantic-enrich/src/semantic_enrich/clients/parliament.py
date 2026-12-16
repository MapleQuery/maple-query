"""House of Commons and LEGISinfo client: the official Parliament record.

Every byte comes from a Parliament of Canada site, so every link the
agent cites is one too:

- ourcommons.ca members XML — sitting and former MPs (since 1997),
  each MP's recorded votes, each division's per-member ballots, the
  session's list of divisions.
- ourcommons.ca Hansard XML — one file per sitting day
  (``/Content/House/<parl><sess>/Debates/<nnn>/HAN<nnn>-E.XML``).
- parl.ca LEGISinfo JSON — the session's bills and each bill's status.

None of these filter by politician name or bill title server-side, so
the slowly-changing lists (members, a session's divisions and bills) are
fetched whole, cached, and matched locally by the caller. The client is
transport only: `fetch` returns raw bytes, parsing lives in
core/parliament_tools.py, so tests swap in fixture bytes keyed by URL.

A missing document (an unknown bill, a sitting that does not exist yet)
answers 302 to the site's ``/ErrorPage/`` rather than 404; that redirect
is not followed and surfaces as `ParliamentNotFoundError`.
"""

from __future__ import annotations

import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from typing import Any, Protocol, runtime_checkable

from tenacity import (
    Retrying,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

OURCOMMONS = "https://www.ourcommons.ca"
LEGISINFO = "https://www.parl.ca/legisinfo/en"
USER_AGENT = "MapleQuery/1.0 (+https://maple-query.vercel.app; government open-data research)"


class ParliamentError(RuntimeError):
    """The source refused, failed, or answered with something unexpected."""


class ParliamentNotFoundError(ParliamentError):
    """The document does not exist (the site redirected to its error page, or 404)."""


class _TransientError(RuntimeError):
    """5xx / connection failure — worth one more attempt."""


@runtime_checkable
class ParliamentClient(Protocol):
    def fetch(self, url: str, *, ttl_s: float = 0) -> bytes:
        """The body at `url`; memoised for `ttl_s` seconds when > 0.

        Raises `ParliamentNotFoundError` for a missing document and
        `ParliamentError` for any other failure.
        """


class _NoErrorPageRedirect(urllib.request.HTTPRedirectHandler):
    """Follow ordinary redirects, but not the hop to the 'not found' page."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        if "/errorpage/" in newurl.lower():
            return None  # urllib then raises HTTPError(code)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class RealParliamentClient:
    def __init__(self, *, timeout_s: float = 20.0, cache_size: int = 64) -> None:
        self._timeout = timeout_s
        self._lock = threading.Lock()
        self._cache: OrderedDict[str, tuple[float, bytes]] = OrderedDict()
        self._cap = cache_size
        self._opener = urllib.request.build_opener(_NoErrorPageRedirect())

    def fetch(self, url: str, *, ttl_s: float = 0) -> bytes:
        if ttl_s > 0:
            with self._lock:
                hit = self._cache.get(url)
                if hit is not None and time.monotonic() - hit[0] < ttl_s:
                    self._cache.move_to_end(url)
                    return hit[1]
        body = self._request(url)
        if ttl_s > 0:
            with self._lock:
                self._cache[url] = (time.monotonic(), body)
                self._cache.move_to_end(url)
                while len(self._cache) > self._cap:
                    self._cache.popitem(last=False)
        return body

    # ── transport ──

    def _request(self, url: str) -> bytes:
        try:
            for attempt in Retrying(
                stop=stop_after_attempt(2),
                wait=wait_exponential_jitter(initial=0.5, max=2.0),
                retry=retry_if_exception_type(_TransientError),
                reraise=True,
            ):
                with attempt:
                    return self._once(url)
        except _TransientError as exc:
            raise ParliamentError(str(exc)) from exc
        raise ParliamentError("unreachable")  # pragma: no cover

    def _once(self, url: str) -> bytes:
        host = urllib.parse.urlsplit(url).netloc
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with self._opener.open(req, timeout=self._timeout) as resp:
                body: bytes = resp.read()
                return body
        except urllib.error.HTTPError as exc:
            if exc.code in (301, 302, 303, 307, 308, 404, 410):
                raise ParliamentNotFoundError(f"{host}: no such document {url}") from exc
            if exc.code >= 500 or exc.code == 429:
                raise _TransientError(f"{host} {exc.code}") from exc
            raise ParliamentError(f"{host} {exc.code} for {url}") from exc
        except TimeoutError as exc:
            raise ParliamentError(f"{host} took over {self._timeout:.0f}s") from exc
        except (urllib.error.URLError, ConnectionError) as exc:
            raise _TransientError(f"{host} unreachable: {exc}") from exc
