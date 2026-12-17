"""Government web tools: `search_government_web` and `fetch_gov_document`.

Most facts about Canadian governments are not tables: who holds an
office, what a budget committed, a wage rate, an election date, what a
law says. These two tools reach them, and only them:

- `search_government_web(query)`: a nested Responses call with OpenAI's
  hosted `web_search`, filtered to `gov_domains.GOV_DOMAINS`. Returns
  findings, each with the page URL and a verbatim quote, so the answer
  (and the eval's re-fetch) can be checked against the page. Any URL
  off the allowlist is dropped here, before the research model sees it.
- `fetch_gov_document(url, find?)`: read one government page or text
  PDF. Allowlisted hosts only, redirects included. `find` returns the
  passages around those words instead of the first N characters.

Both attach a `Coverage` (complete=False: a web page is never proof of
absence) and emit `SourceData` rows the evidence panel and the eval
judge read.
"""

from __future__ import annotations

import io
import json
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from html.parser import HTMLParser
from typing import TYPE_CHECKING, Any

from semantic_enrich.core import agent_events
from semantic_enrich.core.coverage import Coverage, attach
from semantic_enrich.core.gov_domains import GOV_DOMAINS, is_gov_url
from semantic_enrich.core.tool_registry import ToolSpec
from semantic_enrich.providers.logging import get_logger

if TYPE_CHECKING:  # pragma: no cover
    from semantic_enrich.core.agent_tools import ToolContext

_LOG = get_logger("semantic_enrich.gov_web_tools")
_UA = "MapleQuery/1.0 (+https://maple-query.vercel.app; government open-data research)"
_COST_LOCK = threading.Lock()


def _charge(ctx: ToolContext, dollars: float) -> None:
    with _COST_LOCK:
        ctx.state.extra_dollars += dollars


# ── search_government_web ──

_FINDINGS_SCHEMA: dict[str, Any] = {
    "type": "json_schema",
    "name": "gov_findings",
    "strict": True,
    "schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["summary", "findings"],
        "properties": {
            "summary": {"type": "string"},
            "findings": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["fact", "url", "title", "quote", "published"],
                    "properties": {
                        "fact": {"type": "string"},
                        "url": {"type": "string"},
                        "title": {"type": "string"},
                        "quote": {"type": "string"},
                        "published": {"type": "string"},
                    },
                },
            },
        },
    },
}

_SEARCH_INSTRUCTIONS = (
    "You research official Canadian government web pages (federal, provincial, territorial "
    "governments, legislatures, election agencies, officers of parliament). Search, open the "
    "most relevant official pages, and report what they say about the query. Rules: every "
    "finding comes from a page you actually opened in this search; `quote` is copied "
    "VERBATIM from that page (one to three sentences, max 400 characters, containing the "
    "fact's numbers/names/dates); `url` is that page's exact URL; `published` is the page's "
    "date or the period the fact covers if shown, else ''. Prefer the most recent official "
    "figure and say which period it covers. If pages disagree, report both. If nothing "
    "official answers the query, return the closest official facts. Never use memory. "
    "`summary`: 1-3 plain sentences. At most 6 findings."
)

SEARCH_GOVERNMENT_WEB_DESCRIPTION = (
    "Search official Canadian government web pages (canada.ca, gc.ca, parl.ca, provincial and "
    "territorial government and legislature sites, election agencies, auditors general, the "
    "PBO). Returns findings, each with the page URL and a verbatim quote. Use it for facts "
    "that are not in a table: who holds an office, current rates and thresholds, election "
    "dates, what a budget, program, law or announcement says, provincial and territorial "
    "matters, anything the structured tools do not cover. For money totals and counts use "
    "the structured data tools first (StatCan, open.canada.ca, Parliament) and use this "
    "only when no table covers the question or to add context. Cite each finding with its "
    "own `url`. One focused query per call; include the jurisdiction and period."
)


def _parse_findings(text: str) -> tuple[str, list[dict[str, str]]]:
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return text.strip()[:1500], []
    summary = str(data.get("summary") or "")
    findings: list[dict[str, str]] = []
    for f in data.get("findings") or []:
        if not isinstance(f, dict):
            continue
        findings.append(
            {k: str(f.get(k) or "").strip() for k in ("fact", "url", "title", "quote", "published")}
        )
    return summary, findings


def _opened_urls(output: list[dict[str, Any]]) -> set[str]:
    """URLs the hosted search actually surfaced (sources + citations)."""
    urls: set[str] = set()
    for item in output:
        if item.get("type") == "web_search_call":
            action = item.get("action") or {}
            for src in action.get("sources") or []:
                if isinstance(src, dict) and src.get("url"):
                    urls.add(str(src["url"]))
            if action.get("url"):
                urls.add(str(action["url"]))
        elif item.get("type") == "message":
            for part in item.get("content") or []:
                for ann in part.get("annotations") or []:
                    if isinstance(ann, dict) and ann.get("url"):
                        urls.add(str(ann["url"]))
    return urls


def _canon(url: str) -> str:
    parts = urllib.parse.urlsplit(url.strip())
    return f"{parts.netloc.lower()}{parts.path.rstrip('/')}"


def _query_key(query: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", query.lower()))


def run_search_government_web(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Per-turn guard around the paid search: an identical query replays
    its earlier result; past the per-turn cap the call is refused."""
    query = str(args.get("query") or "").strip()
    if not query:
        return {"status": "tool_error", "message": "query is required"}
    state = ctx.state
    key = _query_key(query)
    if key in state.web_results:
        return {**state.web_results[key], "note": "identical query already run this turn; same result"}
    if len(state.web_results) >= ctx.settings.agent_max_web_searches:
        return {
            "status": "budget_exceeded",
            "message": (
                f"{ctx.settings.agent_max_web_searches} government web searches already run this "
                "turn; answer from what you have or read a found page with fetch_gov_document."
            ),
        }
    out = _search(ctx=ctx, query=query)
    if out.get("status") in ("ok", "no_match"):
        state.web_results[key] = out
    return out


def _search(*, ctx: ToolContext, query: str) -> dict[str, Any]:
    settings = ctx.settings
    prompt = f"Today is {date.today().isoformat()}.\nQuery: {query}"
    try:
        result = ctx.openai_client.respond(
            model=settings.agent_web_model,
            instructions=_SEARCH_INSTRUCTIONS,
            input=[{"role": "user", "content": prompt}],
            tools=[{"type": "web_search", "filters": {"allowed_domains": list(GOV_DOMAINS)}}],
            include=["web_search_call.action.sources"],
            reasoning_effort="low",
            max_output_tokens=6000,
            text_format=_FINDINGS_SCHEMA,
            timeout_s=settings.agent_web_timeout_s,
        )
    except Exception as exc:
        _LOG.warning("gov_web_search_failed", error=str(exc)[:300])
        return {
            "status": "source_error",
            "reason": "web_search_unavailable",
            "message": f"government web search failed: {str(exc)[:200]}",
        }
    _charge(
        ctx,
        result.tokens_in * settings.agent_web_input_rate / 1000.0
        + result.tokens_out * settings.agent_web_output_rate / 1000.0
        + max(1, result.web_search_calls) * settings.agent_web_search_call_rate,
    )
    summary, findings = _parse_findings(result.text)
    opened = {_canon(u) for u in _opened_urls(result.output)}
    kept: list[dict[str, str]] = []
    dropped: list[str] = []
    for f in findings:
        url = f["url"]
        if not is_gov_url(url):
            dropped.append(url)
            continue
        # Provenance: when the search reported its sources, a finding's
        # URL must be one of them (no URLs invented by the model).
        f["verified_source"] = "yes" if (not opened or _canon(url) in opened) else "no"
        if opened and f["verified_source"] == "no":
            dropped.append(url)
            continue
        kept.append(f)
    if dropped:
        _LOG.info("gov_web_dropped_urls", dropped=dropped[:10])
    for f in kept:
        ctx.state.returned_urls.add(f["url"])
    ctx.emit(
        agent_events.SourceData(
            source="web",
            table_id="",
            title="Government web search",
            url=kept[0]["url"] if kept else "",
            request={"query": query},
            row_count=len(kept),
            rows=[{k: f[k] for k in ("fact", "quote", "url", "title", "published")} for f in kept],
        )
    )
    if not kept:
        out: dict[str, Any] = {
            "status": "no_match",
            "query": query,
            "summary": summary if findings else "",
            "guidance": (
                "No official page answered this query. Try different wording (official program "
                "or office names, the jurisdiction, French terms), or fetch_gov_document on a "
                "known official page."
            ),
        }
        return attach(out, Coverage(source="web", dataset="Government web search", complete=False))
    payload: dict[str, Any] = {
        "status": "ok",
        "query": query,
        "summary": summary,
        "findings": [
            {
                "fact": f["fact"],
                "quote": f["quote"],
                "published": f["published"],
                "cite_as": f"[{f['title'] or _short_host(f['url'])}]({f['url']})",
            }
            for f in kept
        ],
        "note": (
            "Quotes are from the linked official pages. Cite each fact with its cite_as link. "
            "A web page shows what is published, not that nothing else exists."
        ),
    }
    first = kept[0]
    return attach(
        payload,
        Coverage(
            source="web",
            dataset=first["title"] or _short_host(first["url"]),
            url=first["url"],
            as_of=first["published"] if re.search(r"\b(?:19|20)\d{2}\b", first["published"]) else "",
            complete=False,
            rows_seen=len(kept),
            note="quoted from official web pages",
        ),
    )


def _short_host(url: str) -> str:
    host = urllib.parse.urlsplit(url).hostname or url
    return host.removeprefix("www.")


SEARCH_GOVERNMENT_WEB = ToolSpec(
    name="search_government_web",
    description=SEARCH_GOVERNMENT_WEB_DESCRIPTION,
    parameters={
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {
                "type": "string",
                "description": (
                    "What to find, with jurisdiction and period, e.g. 'Ontario minimum wage 2026'."
                ),
            }
        },
    },
    impl=run_search_government_web,
    source="web",
)


# ── fetch_gov_document ──


class _Text(HTMLParser):
    _SKIP: frozenset[str] = frozenset(
        {"script", "style", "noscript", "nav", "header", "footer", "svg", "form", "button"}
    )
    _BLOCK: frozenset[str] = frozenset(
        {
            "p",
            "div",
            "li",
            "tr",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "section",
            "article",
            "br",
            "table",
            "dt",
            "dd",
        }
    )

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.title = ""
        self._skip = 0
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._SKIP:
            self._skip += 1
        elif tag == "title":
            self._in_title = True
        elif tag in ("td", "th"):
            self.parts.append(" | ")
        elif tag in self._BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP and self._skip:
            self._skip -= 1
        elif tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data
        elif not self._skip:
            self.parts.append(data)


def html_to_text(raw: str) -> tuple[str, str]:
    parser = _Text()
    try:
        parser.feed(raw)
        parser.close()
    except Exception:  # malformed markup: keep what parsed
        pass
    text = "".join(parser.parts)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\s*\n\s*", "\n", text).strip()
    return parser.title.strip(), text


def pdf_to_text(body: bytes, max_pages: int = 80) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(body))
    pages = []
    for page in reader.pages[:max_pages]:
        try:
            pages.append(page.extract_text() or "")
        except Exception:  # one bad page does not lose the document
            pages.append("")
    return re.sub(r"[ \t]+", " ", "\n".join(pages)).strip()


class _GovOnlyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        if not is_gov_url(newurl):
            raise urllib.error.HTTPError(newurl, 451, "redirect off the government allowlist", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(_GovOnlyRedirect)


def _passages(text: str, words: list[str], width: int, limit: int) -> str:
    low = text.lower()
    spans: list[tuple[int, int]] = []
    for w in words:
        w = w.lower().strip()
        if len(w) < 3:
            continue
        for m in re.finditer(re.escape(w), low):
            spans.append((max(0, m.start() - width), min(len(text), m.end() + width)))
    if not spans:
        return ""
    spans.sort()
    merged: list[list[int]] = [list(spans[0])]
    for a, b in spans[1:]:
        if a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    out: list[str] = []
    total = 0
    for a, b in merged:
        chunk = text[a:b].strip()
        if total + len(chunk) > limit:
            break
        out.append(chunk)
        total += len(chunk)
    return "\n…\n".join(out)


def run_fetch_gov_document(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    url = str(args.get("url") or "").strip()
    find = args.get("find") or []
    if isinstance(find, str):
        find = [find]
    words = [str(w) for w in find if str(w).strip()][:8]
    if not is_gov_url(url):
        return {
            "status": "tool_error",
            "message": "only official Canadian government URLs can be fetched (see search_government_web)",
        }
    settings = ctx.settings
    req = urllib.request.Request(url, headers={"User-Agent": _UA, "Accept": "text/html,application/pdf,*/*"})
    try:
        with _OPENER.open(req, timeout=settings.agent_fetch_timeout_s) as resp:
            final_url = resp.geturl()
            ctype = (resp.headers.get("Content-Type") or "").lower()
            body = resp.read(settings.agent_fetch_max_bytes + 1)
    except urllib.error.HTTPError as exc:
        return {"status": "source_error", "reason": "fetch_failed", "message": f"HTTP {exc.code} for {url}"}
    except Exception as exc:
        return {
            "status": "source_error",
            "reason": "fetch_failed",
            "message": f"{type(exc).__name__}: {str(exc)[:160]}",
        }
    oversize = len(body) > settings.agent_fetch_max_bytes
    title = ""
    if "pdf" in ctype or final_url.lower().endswith(".pdf") or body[:5] == b"%PDF-":
        try:
            text = pdf_to_text(body[: settings.agent_fetch_max_bytes])
        except Exception as exc:
            return {"status": "source_error", "reason": "pdf_unreadable", "message": str(exc)[:200]}
        kind = "pdf"
        if len(text) < 200:
            return {
                "status": "no_match",
                "message": "PDF has no extractable text (scanned image); OCR is not supported.",
                "url": final_url,
            }
    elif "html" in ctype or "xml" in ctype or ctype.startswith("text/") or not ctype:
        title, text = html_to_text(body.decode("utf-8", errors="replace"))
        kind = "html"
    else:
        return {"status": "tool_error", "message": f"unsupported content type {ctype!r}"}
    limit = settings.agent_fetch_max_chars
    excerpt = _passages(text, words, width=600, limit=limit) if words else ""
    mode = "passages" if excerpt else "start"
    if not excerpt:
        excerpt = text[:limit]
    truncated = oversize or len(text) > len(excerpt)
    ctx.state.returned_urls.add(url)
    ctx.state.returned_urls.add(final_url)
    label = title or _short_host(final_url)
    ctx.emit(
        agent_events.SourceData(
            source="gov_document",
            table_id="",
            title=label,
            url=final_url,
            request={"url": url, "find": words},
            row_count=1,
            rows=[{"url": final_url, "title": label, "quote": excerpt[:3000]}],
        )
    )
    payload: dict[str, Any] = {
        "status": "ok",
        "url": final_url,
        "title": label,
        "kind": kind,
        "total_chars": len(text),
        "excerpt_mode": mode,
        "text": excerpt,
        "cite_as": f"[{label}]({final_url})",
    }
    if words and mode == "start":
        payload["guidance"] = "None of the `find` words occur in the document; showing its start."
    return attach(
        payload,
        Coverage(
            source="gov_document",
            dataset=label,
            url=final_url,
            complete=not truncated,
            cap_hit=truncated,
            rows_seen=len(excerpt),
            rows_total=len(text),
            note="characters of page text read" if truncated else "",
        ),
    )


FETCH_GOV_DOCUMENT = ToolSpec(
    name="fetch_gov_document",
    description=(
        "Read one official Canadian government web page or text PDF (allowlisted government "
        "hosts only; scanned PDFs are not supported). Pass `find` with a few distinctive words "
        "to get the passages around them in a long document (budgets, reports, public "
        "accounts, expense disclosures). Use it to read a page that search_government_web or "
        "another tool linked, or a well-known official URL. Cite it with `cite_as`."
    ),
    parameters={
        "type": "object",
        "additionalProperties": False,
        "required": ["url"],
        "properties": {
            "url": {"type": "string", "description": "https URL on a government host"},
            "find": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Optional words or short phrases to locate in the document",
            },
        },
    },
    impl=run_fetch_gov_document,
    source="gov_document",
)
