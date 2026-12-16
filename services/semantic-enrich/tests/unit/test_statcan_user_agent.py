"""WDS rejects urllib's default User-Agent with 403; every request must
carry the product's own identifying User-Agent."""
from __future__ import annotations

import io
import urllib.request
from typing import Any

import pytest

from semantic_enrich.clients import statcan


class _Resp(io.BytesIO):
    def __enter__(self) -> _Resp:
        return self

    def __exit__(self, *a: object) -> None:
        return None


def test_get_and_post_send_the_product_user_agent(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[urllib.request.Request] = []

    def fake_urlopen(req: urllib.request.Request, timeout: float) -> Any:
        seen.append(req)
        return _Resp(b'[{"status": "SUCCESS", "object": {}}]')

    monkeypatch.setattr(statcan.urllib.request, "urlopen", fake_urlopen)
    client = statcan.RealStatCanClient()
    client._get("getAllCubesListLite")
    client._post("getCubeMetadata", [{"productId": 1}])
    assert len(seen) == 2
    for req in seen:
        ua = req.get_header("User-agent")
        assert ua == statcan.USER_AGENT
        assert ua.startswith("MapleQuery/") and "Mozilla" not in ua
