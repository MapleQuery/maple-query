"""`GET /politicians` and `GET /politicians/{slug}`: the web app's
profile pages for the Prime Minister and the 13 premiers.

Reads the same curated tables, through the same functions, as the
agent's `politician_profile` tool (`semantic_enrich.core.politician_tools`),
so a page and an answer never disagree. Bearer-protected like every
other route; the web app calls these through its server-side relay.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from semantic_enrich.core import politician_tools as pt

from agent_service.auth import BearerAuth
from agent_service.deps import AppState, get_app_state

router = APIRouter()

_COVERAGE_ALL_SQL = """
SELECT person_id, category, status, records, latest_date
FROM `{ds}.source_coverage`
""".strip()


@router.get("/politicians", dependencies=[BearerAuth])
def list_politicians(state: AppState = Depends(get_app_state)) -> dict[str, Any]:
    people = pt.roster(state.bq, state.loop_settings)
    ds = f"{state.loop_settings.gcp_project_id}.{state.loop_settings.bq_dataset_curated}"
    rows = [pt.plain_row(r) for r in state.bq.query_rows(_COVERAGE_ALL_SQL.format(ds=ds))]
    out = []
    for p in people:
        mine = [r for r in rows if r["person_id"] == p["person_id"]]
        summary = pt.category_summary(
            [{**r, "source_key": "", "publisher": "", "source_url": ""} for r in mine]
        )
        out.append(
            {
                "slug": p["slug"],
                "display_name": p["display_name"],
                "current_title": p["current_title"],
                "jurisdiction": p["jurisdiction"],
                "jurisdiction_name": p["jurisdiction_name"],
                "level": p["level"],
                "party": p.get("party"),
                "in_office_since": p.get("in_office_since"),
                "records": sum(int(r.get("records") or 0) for r in mine),
                "categories": {
                    c: {"status": v["status"], "records": v["records"]} for c, v in summary.items()
                },
            }
        )
    return {"politicians": out, "categories": pt.CATEGORY_LABELS}


@router.get("/politicians/{slug}", dependencies=[BearerAuth])
def get_politician(
    slug: str,
    state: AppState = Depends(get_app_state),
    per_category: int = Query(default=50, ge=1, le=200),
) -> dict[str, Any]:
    people = pt.roster(state.bq, state.loop_settings)
    person = next((p for p in people if p["slug"] == slug), None)
    if person is None:
        raise HTTPException(status_code=404, detail=f"no profile for {slug!r}")
    base = pt.profile(state.bq, state.loop_settings, person, limit=1)
    categories = pt.category_summary(base["sources"])
    records: dict[str, list[dict[str, Any]]] = {}
    for cat in pt.CATEGORIES:
        if categories.get(cat, {}).get("records"):
            got = pt.profile(state.bq, state.loop_settings, person, category=cat, limit=per_category)
            records[cat] = got["records"]
    return {
        "person": person,
        "terms": base["terms"],
        "categories": categories,
        "category_labels": pt.CATEGORY_LABELS,
        "status_meaning": pt.STATUS_WORDING,
        "totals": base["totals"],
        "records": records,
    }
