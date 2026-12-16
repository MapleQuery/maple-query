from __future__ import annotations

import io
import urllib.error
from types import SimpleNamespace
from typing import Any

import pytest

from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_tools, gov_web_tools
from semantic_enrich.core.coverage import from_result


def _ctx() -> Any:
    settings = Settings(openai_api_key="sk", gcp_project_id="p", agent_trace_sessions=False)  # type: ignore[arg-type]
    state = agent_tools.LoopState(conversation_id="c", turn_id="t", question="q")
    events: list[Any] = []
    return SimpleNamespace(settings=settings, state=state, emit=events.append, events=events)


def test_html_to_text_drops_chrome_and_keeps_cells() -> None:
    title, text = gov_web_tools.html_to_text(
        "<html><head><title>Budget 2025</title><script>x=1</script></head><body><nav>menu</nav>"
        "<h1>Housing</h1><p>We invest $4.3&nbsp;billion.</p>"
        "<table><tr><td>A</td><td>1</td></tr></table></body></html>"
    )
    assert title == "Budget 2025"
    assert "menu" not in text and "x=1" not in text
    assert "We invest $4.3\xa0billion." in text and "| A | 1" in text


def test_fetch_refuses_non_government_hosts() -> None:
    out = gov_web_tools.run_fetch_gov_document(ctx=_ctx(), args={"url": "https://example.com/x"})
    assert out["status"] == "tool_error"


class _Resp(io.BytesIO):
    def __init__(self, body: bytes, url: str, ctype: str) -> None:
        super().__init__(body)
        self._url = url
        self.headers = {"Content-Type": ctype}

    def geturl(self) -> str:
        return self._url

    def __enter__(self) -> _Resp:
        return self

    def __exit__(self, *a: object) -> None:
        return None


def test_fetch_html_passages_and_coverage(monkeypatch: pytest.MonkeyPatch) -> None:
    url = "https://www.canada.ca/en/x.html"
    body = ("<title>T</title><p>" + "filler " * 3000 + "The rate is $18.15 per hour.</p>").encode()
    monkeypatch.setattr(gov_web_tools._OPENER, "open", lambda req, timeout: _Resp(body, url, "text/html"))
    ctx = _ctx()
    out = gov_web_tools.run_fetch_gov_document(ctx=ctx, args={"url": url, "find": ["per hour"]})
    assert out["status"] == "ok" and "$18.15 per hour" in out["text"] and out["excerpt_mode"] == "passages"
    cov = from_result(out)
    assert cov is not None and cov.cap_hit and not cov.is_complete()
    assert url in ctx.state.returned_urls
    assert ctx.events and ctx.events[0].source == "gov_document"


def test_redirect_off_allowlist_is_refused() -> None:
    handler = gov_web_tools._GovOnlyRedirect()
    with pytest.raises(urllib.error.HTTPError):
        handler.redirect_request(None, None, 302, "Found", {}, "https://evil.example.com/")


def test_both_tools_registered() -> None:
    names = {t["name"] for t in agent_tools.responses_tool_schemas(Settings())}
    assert {"search_government_web", "fetch_gov_document"} <= names


def test_identical_query_replays_and_cap_refuses(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    def fake_search(*, ctx: Any, query: str) -> dict[str, Any]:
        calls.append(query)
        return {"status": "ok", "findings": [], "q": query}

    monkeypatch.setattr(gov_web_tools, "_search", fake_search)
    ctx = _ctx()
    ctx.settings = ctx.settings.model_copy(update={"agent_max_web_searches": 2})
    first = gov_web_tools.run_search_government_web(ctx=ctx, args={"query": "Ontario minimum wage"})
    again = gov_web_tools.run_search_government_web(ctx=ctx, args={"query": "ontario  minimum-wage!"})
    assert calls == ["Ontario minimum wage"] and again["q"] == first["q"] and "note" in again
    gov_web_tools.run_search_government_web(ctx=ctx, args={"query": "b"})
    over = gov_web_tools.run_search_government_web(ctx=ctx, args={"query": "c"})
    assert over["status"] == "budget_exceeded" and calls == ["Ontario minimum wage", "b"]
