"""open.canada.ca CKAN: resource metadata, DataStore row totals, and
streaming the bulk file."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential


@dataclass(frozen=True)
class ResourceMeta:
    resource_id: str
    package_id: str
    url: str
    last_modified: datetime | None
    size: int | None


class CkanClient:
    def __init__(self, *, base: str, user_agent: str, timeout: float) -> None:
        self._base = base.rstrip("/")
        self._http = httpx.Client(
            headers={"User-Agent": user_agent},
            timeout=httpx.Timeout(timeout, connect=30.0),
            follow_redirects=True,
        )

    @retry(
        retry=retry_if_exception_type(httpx.HTTPError),
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=2, max=60),
        reraise=True,
    )
    def _action(self, name: str, params: dict[str, Any]) -> Any:
        resp = self._http.get(f"{self._base}/{name}", params=params)
        resp.raise_for_status()
        body = resp.json()
        if not body.get("success"):
            raise httpx.HTTPError(f"CKAN {name} failed: {body.get('error')}")
        return body["result"]

    def resource(self, resource_id: str) -> ResourceMeta:
        res = self._action("resource_show", {"id": resource_id})
        modified = res.get("last_modified") or res.get("metadata_modified")
        return ResourceMeta(
            resource_id=resource_id,
            package_id=str(res.get("package_id") or ""),
            url=str(res["url"]),
            last_modified=datetime.fromisoformat(modified) if modified else None,
            size=int(res["size"]) if res.get("size") else None,
        )

    def datastore_total(self, resource_id: str) -> int:
        result = self._action("datastore_search", {"resource_id": resource_id, "limit": 0})
        return int(result["total"])

    def stream(self, url: str, *, chunk_size: int = 8 * 1024 * 1024) -> Iterator[bytes]:
        with self._http.stream("GET", url) as resp:
            resp.raise_for_status()
            yield from resp.iter_bytes(chunk_size)
