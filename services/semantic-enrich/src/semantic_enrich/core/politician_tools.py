"""`politician_profile`: the Prime Minister's and the premiers' records,
read from the `curated` profile tables that `curate politicians` builds
weekly (services/curate; design docs/design/politician-profiles.md).

Fixed, parameterised queries over small tables (no model-written SQL).
Every result carries:

- the records it returns, each with the government `source_url` it was
  read from (the only links the answer may cite);
- totals computed over ALL matching rows (not just the rows shown),
  never adding `is_cumulative` rows (year-to-date or summary figures);
- per-source coverage from `curated.source_coverage`: what is ingested,
  what the government does not publish (yet), what blocks scripts; and
- one `Coverage` block, `complete` only when every source for the asked
  categories was read in full this week.

The same functions back the web app's `/politicians` pages
(agent-service `routes/politicians.py`), so the page and the agent
always show the same numbers.
"""

from __future__ import annotations

import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from google.cloud import bigquery

from semantic_enrich.core import agent_events
from semantic_enrich.core.coverage import Coverage, attach
from semantic_enrich.core.gov_domains import is_gov_url
from semantic_enrich.core.tool_registry import ToolSpec

if TYPE_CHECKING:  # pragma: no cover
    from semantic_enrich.clients.bq import BqClient
    from semantic_enrich.config.settings import Settings
    from semantic_enrich.core.agent_tools import ToolContext

CATEGORIES: tuple[str, ...] = (
    "executive_expenses",
    "member_expenses",
    "contracts",
    "legislative",
    "contributions",
    "ethics",
)

CATEGORY_LABELS: dict[str, str] = {
    "executive_expenses": "Travel, hospitality and office expenses as premier / prime minister",
    "member_expenses": "Expenses as an elected member (MP / MLA)",
    "contracts": "Contracts awarded by the leader's office or department (department spending, not personal)",
    "legislative": "Votes and bills",
    "contributions": "Election contributions received (totals; donors never named)",
    "ethics": "Ethics disclosures and gifts",
}

STATUS_WORDING: dict[str, str] = {
    "ingested": "read in full this week",
    "stale": "this week's refresh failed; showing the last good copy",
    "error": "could not be read",
    "not_published": "not published by the government",
    "blocked": "published, but the government site blocks automated access",
    "pending": "published, not yet machine-readable for us (e.g. scanned PDF)",
}

_CACHE_TTL_S = 600.0
_roster_lock = threading.Lock()
_roster_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}


# ── SQL (parameterised; `{ds}` is our own project.dataset) ──

_ROSTER_SQL = """
SELECT p.person_id, p.slug, p.display_name, p.jurisdiction, p.jurisdiction_name,
       p.level, p.current_office, p.current_title, p.party, p.in_office_since,
       p.official_profile_url, p.notes,
       ARRAY(SELECT n.name_raw FROM `{ds}.politician_names` n WHERE n.person_id = p.person_id) AS names
FROM `{ds}.politicians` p
ORDER BY p.level, p.jurisdiction_name
""".strip()

_TERMS_SQL = """
SELECT term_id, office, title, start_date, end_date, party, district, source_url
FROM `{ds}.office_terms` WHERE person_id = @pid ORDER BY start_date DESC
""".strip()

_COVERAGE_SQL = """
SELECT category, source_key, status, reason, publisher, source_url, records, quarantined,
       earliest_date, latest_date, next_expected, updated_at
FROM `{ds}.source_coverage`
WHERE person_id = @pid AND (@cat IS NULL OR category = @cat)
ORDER BY category, source_key
""".strip()

_WHERE = """
person_id = @pid
  AND (@cat IS NULL OR category = @cat)
  AND (@rtype IS NULL OR record_type = @rtype)
  AND (@since IS NULL OR COALESCE(event_date, period_end, period_start) >= @since)
  AND (@until IS NULL OR COALESCE(event_date, period_start, period_end) <= @until)
  AND (@q IS NULL OR LOWER(CONCAT(title, ' ', IFNULL(counterparty, ''), ' ', IFNULL(location, ''),
       ' ', IFNULL(details, ''))) LIKE CONCAT('%', LOWER(@q), '%'))
""".strip()

_TOTALS_SQL = f"""
SELECT category, record_type, office,
       COUNT(*) AS records,
       COUNTIF(amount_cad IS NOT NULL AND NOT is_cumulative) AS summed_records,
       SUM(IF(is_cumulative, NULL, amount_cad)) AS total_cad,
       COUNTIF(is_cumulative) AS cumulative_records,
       MIN(COALESCE(event_date, period_start, period_end)) AS first_date,
       MAX(COALESCE(event_date, period_end, period_start)) AS last_date
FROM `{{ds}}.politician_records`
WHERE {_WHERE}
GROUP BY category, record_type, office
ORDER BY category, record_type, office
""".strip()

_RECORDS_SQL = f"""
SELECT category, record_type, office, event_date, period_start, period_end, fiscal_year,
       amount_cad, is_cumulative, title, counterparty, location, details,
       source_publisher, source_url, source_key
FROM `{{ds}}.politician_records`
WHERE {_WHERE}
ORDER BY COALESCE(event_date, period_end, period_start) DESC NULLS LAST, record_id
LIMIT @lim
""".strip()

# The web profile page: the newest @lim records of EACH category, one query.
_RECORDS_PER_CATEGORY_SQL = f"""
SELECT category, record_type, office, event_date, period_start, period_end, fiscal_year,
       amount_cad, is_cumulative, title, counterparty, location, details,
       source_publisher, source_url, source_key
FROM `{{ds}}.politician_records`
WHERE {_WHERE}
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY category
  ORDER BY COALESCE(event_date, period_end, period_start) DESC NULLS LAST, record_id
) <= @lim
ORDER BY category, COALESCE(event_date, period_end, period_start) DESC NULLS LAST, record_id
""".strip()


def _ds(settings: Settings) -> str:
    return f"{settings.gcp_project_id}.{settings.bq_dataset_curated}"


def _plain(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Decimal):
        return str(value.quantize(Decimal("0.01")))
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    return str(value)


def plain_row(r: dict[str, Any]) -> dict[str, Any]:
    return {str(k): _plain(v) for k, v in r.items()}


# ── roster + name resolution ──


def _fold(text: str) -> str:
    t = unicodedata.normalize("NFKD", text)
    t = "".join(c for c in t if not unicodedata.combining(c)).casefold()
    return re.sub(r"[^a-z0-9 ]+", " ", t.replace("-", " ")).strip()


def roster(bq: BqClient, settings: Settings) -> list[dict[str, Any]]:
    key = _ds(settings)
    with _roster_lock:
        hit = _roster_cache.get(key)
        if hit and time.monotonic() - hit[0] < _CACHE_TTL_S:
            return hit[1]
    rows = [plain_row(r) for r in bq.query_rows(_ROSTER_SQL.format(ds=key))]
    with _roster_lock:
        _roster_cache[key] = (time.monotonic(), rows)
    return rows


def reset_cache() -> None:
    with _roster_lock:
        _roster_cache.clear()


_JUR_ALIASES: dict[str, tuple[str, ...]] = {
    "ca": ("canada", "federal", "prime minister", "pm"),
    "on": ("ontario",),
    "qc": ("quebec",),
    "ns": ("nova scotia",),
    "nb": ("new brunswick",),
    "mb": ("manitoba",),
    "bc": ("british columbia", "b c"),
    "pe": ("prince edward island", "pei", "p e i"),
    "sk": ("saskatchewan",),
    "ab": ("alberta",),
    "nl": ("newfoundland", "labrador", "newfoundland and labrador"),
    "nt": ("northwest territories", "nwt", "n w t"),
    "nu": ("nunavut",),
    "yt": ("yukon",),
}


def resolve(people: list[dict[str, Any]], query: str) -> list[dict[str, Any]]:
    """Exact slug, then full name or a name spelling a source uses, then
    family name, then jurisdiction ("premier of ontario", "PEI", "PM").
    Several matches are returned as-is (the caller asks which one)."""
    q = _fold(query)
    if not q:
        return []
    by_slug = [p for p in people if p["slug"] == query.strip().lower()]
    if by_slug:
        return by_slug
    full = [
        p for p in people if _fold(p["display_name"]) == q or q in {_fold(n) for n in p.get("names") or []}
    ]
    if full:
        return full
    words = set(q.split())
    named = [p for p in people if _fold(p["display_name"]).split()[-1] in words]
    if len(named) == 1:
        return named
    padded = f" {q} "
    jur = [
        p
        for p in people
        if f" {p['jurisdiction']} " in padded
        or any(f" {a} " in padded for a in _JUR_ALIASES.get(p["jurisdiction"], ()))
    ]
    if jur:
        # "premier of canada" is not a thing; prefer an exact office word.
        return jur
    return named


# ── profile read (shared by the tool and the web routes) ──


def profile(
    bq: BqClient,
    settings: Settings,
    person: dict[str, Any],
    *,
    category: str | None = None,
    record_type: str | None = None,
    since: date | None = None,
    until: date | None = None,
    query: str | None = None,
    limit: int = 25,
    per_category: bool = False,
) -> dict[str, Any]:
    """Terms, coverage, totals and the newest `limit` records (or the
    newest `limit` per category with `per_category`): four queries, run
    concurrently."""
    ds = _ds(settings)
    pid = bigquery.ScalarQueryParameter("pid", "STRING", person["person_id"])
    params = [
        pid,
        bigquery.ScalarQueryParameter("cat", "STRING", category),
        bigquery.ScalarQueryParameter("rtype", "STRING", record_type),
        bigquery.ScalarQueryParameter("since", "DATE", since),
        bigquery.ScalarQueryParameter("until", "DATE", until),
        bigquery.ScalarQueryParameter("q", "STRING", query or None),
    ]
    lim = bigquery.ScalarQueryParameter("lim", "INT64", limit)
    rec_sql = _RECORDS_PER_CATEGORY_SQL if per_category else _RECORDS_SQL

    def rows(sql: str, ps: list[Any]) -> list[dict[str, Any]]:
        return [plain_row(r) for r in bq.query_rows(sql.format(ds=ds), params=ps)]

    with ThreadPoolExecutor(max_workers=4) as pool:
        f_terms = pool.submit(rows, _TERMS_SQL, [pid])
        f_sources = pool.submit(rows, _COVERAGE_SQL, [pid, params[1]])
        f_totals = pool.submit(rows, _TOTALS_SQL, params)
        f_records = pool.submit(rows, rec_sql, [*params, lim])
        terms, sources, totals, records = (
            f_terms.result(),
            f_sources.result(),
            f_totals.result(),
            f_records.result(),
        )
    fallback = str(person.get("official_profile_url") or "")
    for rec in records:
        # curate only stores government hosts; this guards the allowlist
        # drifting apart from curate's (tests/unit/test_politician_hosts.py).
        if not is_gov_url(str(rec.get("source_url") or "")):
            rec["source_url"] = fallback
    for src in sources:
        if not is_gov_url(str(src.get("source_url") or "")):
            src["source_url"] = fallback
    return {"person": person, "terms": terms, "sources": sources, "totals": totals, "records": records}


def category_summary(sources: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Per category: the best status among its sources and the reasons."""
    order = ["ingested", "stale", "pending", "blocked", "not_published", "error"]
    out: dict[str, dict[str, Any]] = {}
    for cat in CATEGORIES:
        rows = [s for s in sources if s.get("category") == cat]
        if not rows:
            continue
        best = min((str(s["status"]) for s in rows), key=lambda st: order.index(st) if st in order else 99)
        out[cat] = {
            "label": CATEGORY_LABELS[cat],
            "status": best,
            "records": sum(int(s.get("records") or 0) for s in rows),
            "latest_date": max((s["latest_date"] for s in rows if s.get("latest_date")), default=None),
            "sources": [
                {
                    "source_key": s["source_key"],
                    "publisher": s["publisher"],
                    "status": s["status"],
                    "status_meaning": STATUS_WORDING.get(str(s["status"]), ""),
                    "reason": s.get("reason"),
                    "url": s["source_url"],
                    "records": s.get("records"),
                    "earliest_date": s.get("earliest_date"),
                    "latest_date": s.get("latest_date"),
                    "next_expected": s.get("next_expected"),
                }
                for s in rows
            ],
        }
    return out


# ── the tool ──


class _ArgError(ValueError):
    pass


def _opt_date(args: dict[str, Any], key: str) -> date | None:
    v = args.get(key)
    if v in (None, ""):
        return None
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError as exc:
        raise _ArgError(f"{key} must be an ISO date (YYYY-MM-DD)") from exc


def run_politician_profile(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    who = str(args.get("person") or "").strip()
    category = args.get("category") or None
    if category is not None and category not in CATEGORIES:
        return {"status": "tool_error", "message": f"category must be one of {list(CATEGORIES)}"}
    try:
        since, until = _opt_date(args, "since"), _opt_date(args, "until")
    except _ArgError as exc:
        return {"status": "tool_error", "message": str(exc)}
    raw_limit = args.get("limit", 25)
    limit = max(1, min(100, int(raw_limit))) if isinstance(raw_limit, (int, float)) else 25
    try:
        people = roster(ctx.bq, ctx.settings)
    except Exception as exc:
        return {
            "status": "source_error",
            "message": f"The politician profile tables could not be read ({type(exc).__name__}).",
        }
    roster_list = [
        {"person": p["display_name"], "title": p["current_title"], "slug": p["slug"]} for p in people
    ]
    if not who:
        return {"status": "ok", "people": roster_list, "message": "Pass `person` to read one profile."}
    matches = resolve(people, who)
    if not matches:
        return {
            "status": "no_match",
            "message": (
                f"{who!r} is not one of the profiled leaders (the Prime Minister and the 13 current "
                "premiers). For other politicians use find_politician / parliament tools or "
                "search_government_web."
            ),
            "people": roster_list,
        }
    if len(matches) > 1:
        return {
            "status": "ambiguous",
            "message": "Several leaders match; call again with one slug.",
            "people": [{"person": p["display_name"], "slug": p["slug"]} for p in matches],
        }
    person = matches[0]
    try:
        prof = profile(
            ctx.bq,
            ctx.settings,
            person,
            category=category,
            record_type=args.get("record_type") or None,
            since=since,
            until=until,
            query=(str(args["query"]) if args.get("query") else None),
            limit=limit,
        )
    except Exception as exc:
        return {
            "status": "source_error",
            "message": f"The profile could not be read ({type(exc).__name__}). Say so; do not guess.",
        }
    cats = category_summary(prof["sources"])
    matched = sum(int(t.get("records") or 0) for t in prof["totals"])
    statuses = {s["status"] for s in prof["sources"] if s["status"] != "not_published"}
    complete = bool(prof["sources"]) and statuses <= {"ingested"}
    gaps = [
        f"{CATEGORY_LABELS[c]}: {STATUS_WORDING.get(v['status'], v['status'])}"
        + (f" ({v['sources'][0]['reason']})" if v["sources"] and v["sources"][0].get("reason") else "")
        for c, v in cats.items()
        if v["status"] != "ingested"
    ]
    dates = [t["first_date"] for t in prof["totals"] if t.get("first_date")] + [
        t["last_date"] for t in prof["totals"] if t.get("last_date")
    ]
    cite = [{"title": s["publisher"], "url": s["source_url"]} for s in prof["sources"]]
    result: dict[str, Any] = {
        "status": "ok",
        "person": {
            k: person.get(k)
            for k in (
                "display_name",
                "slug",
                "current_title",
                "party",
                "in_office_since",
                "official_profile_url",
                "jurisdiction_name",
                "notes",
            )
        },
        "terms": prof["terms"],
        "filters": {
            "category": category,
            "record_type": args.get("record_type"),
            "since": _plain(since),
            "until": _plain(until),
            "query": args.get("query"),
        },
        "categories": cats,
        "totals": prof["totals"],
        "records_matched": matched,
        "records_shown": len(prof["records"]),
        "records": prof["records"],
        "cite_as": cite,
        "how_to_read": (
            "Every record has the government source_url it was read from: cite those. Totals are over "
            "all matching records, not just the ones shown; never add rows with is_cumulative=true. "
            "`office` says whether a record was as premier/PM or as an elected member. Contracts are "
            "department spending, not the leader's personal spending. A category whose status is "
            "not_published / blocked / pending has no records because of that status: say so "
            "(e.g. 'Quebec has not yet published the premier's office expenses for this period'), "
            "never 'they spent nothing'. Zero matched records with status ingested means: no record "
            "in that source for the filters asked, as read through the source's latest_date. Say it "
            "that way ('no gift in the Ethics Commissioner's registry through 2026-12-15'), not "
            "'none exists'. Report what the records show; don't characterise them ('more detailed', "
            "'clean', 'opposed his government') beyond what a record states."
        ),
    }
    ctx.emit(
        agent_events.SourceData(
            source="curated",
            table_id="politician_records",
            title=f"Government records for {person['display_name']} ({person['current_title']})",
            url=str(person.get("official_profile_url") or ""),
            # What was read, so a reader (and the eval judge) can check
            # "who holds the office now" and "no record in a source read in
            # full through <date>" against this event, not only the rows.
            request={
                **{k: v for k, v in result["filters"].items() if v},
                "person": {
                    k: person.get(k)
                    for k in ("display_name", "current_title", "in_office_since", "official_profile_url")
                },
                "records_matched": matched,
                "totals": prof["totals"][:30],
                "sources_read": [
                    {
                        "category": s["category"],
                        "publisher": s["publisher"],
                        "status": s["status"],
                        "status_meaning": STATUS_WORDING.get(str(s["status"]), ""),
                        "records_for_person": s.get("records"),
                        "earliest_date": s.get("earliest_date"),
                        "latest_date": s.get("latest_date"),
                        "url": s["source_url"],
                        "reason": (s.get("reason") or "")[:300] or None,
                    }
                    for s in prof["sources"]
                ],
                "terms": [
                    {k: t.get(k) for k in ("title", "start_date", "end_date", "district")}
                    for t in prof["terms"]
                ],
            },
            row_count=matched,
            rows=prof["records"][:100],
        )
    )
    return attach(
        result,
        Coverage(
            source="curated.politician_records",
            dataset=f"Government records for {person['display_name']}",
            url=str(person.get("official_profile_url") or ""),
            period_start=min(dates) if dates else "",
            period_end=max(dates) if dates else "",
            complete=complete,
            rows_seen=matched,
            rows_total=matched,
            cap_hit=False,
            note="; ".join(gaps)[:400],
        ),
    )


_DESCRIPTION = (
    "Records of Canada's Prime Minister and the 13 current provincial/territorial premiers, built "
    "weekly from government sources only: travel, hospitality and office expenses as premier/PM; "
    "expenses as an MP/MLA; contracts of their office or department; votes and bills; election "
    "contribution totals; ethics disclosures and gifts. USE THIS FIRST for any question about one of "
    "these leaders' spending, trips, gifts, votes or donations (e.g. 'How much did Doug Ford spend on "
    "travel', 'gifts Mark Carney disclosed', 'Danielle Smith hospitality 2025'). It returns totals "
    "over all matching rows, the newest records with their source_url, and per-category coverage "
    "saying what each government publishes, what is not published yet (new premiers), and what "
    "blocks automated access (Yukon, PEI). Answer from it and cite record source_urls; use "
    "search_government_web only for what it marks not covered. Call with no `person` to list the "
    "leaders."
)

POLITICIAN_PROFILE = ToolSpec(
    name="politician_profile",
    description=_DESCRIPTION,
    parameters={
        "type": "object",
        "properties": {
            "person": {
                "type": "string",
                "description": "Name, slug, or jurisdiction ('Doug Ford', 'premier of Alberta', 'PM').",
            },
            "category": {
                "type": "string",
                "enum": list(CATEGORIES),
                "description": "Optional: one category.",
            },
            "record_type": {
                "type": "string",
                "description": "Optional exact type, e.g. travel, hospitality, gift, vote, contract.",
            },
            "since": {"type": "string", "description": "Optional ISO date: records on/after."},
            "until": {"type": "string", "description": "Optional ISO date: records on/before."},
            "query": {
                "type": "string",
                "description": "Optional text filter on title/vendor/place (e.g. 'Washington', 'Everton').",
            },
            "limit": {"type": "integer", "description": "Records to show (1-100, default 25)."},
        },
        "required": [],
    },
    impl=run_politician_profile,
    source="curated",
)
