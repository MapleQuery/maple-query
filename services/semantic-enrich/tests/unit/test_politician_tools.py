"""politician_profile: name resolution, coverage-driven wording, totals
that never add cumulative rows, and a Coverage block on every ok result."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest

from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_events, agent_tools, politician_tools, tool_registry

ROSTER = [
    {
        "person_id": "pol:ca:mark-carney",
        "slug": "mark-carney",
        "display_name": "Mark Carney",
        "jurisdiction": "ca",
        "jurisdiction_name": "Canada",
        "level": "federal",
        "current_office": "prime_minister",
        "current_title": "Prime Minister of Canada",
        "party": "Liberal Party of Canada",
        "in_office_since": date(2025, 3, 14),
        "official_profile_url": "https://www.pm.gc.ca/en",
        "notes": None,
        "names": ["Carney, Right Honourable Mark"],
    },
    {
        "person_id": "pol:on:doug-ford",
        "slug": "doug-ford",
        "display_name": "Doug Ford",
        "jurisdiction": "on",
        "jurisdiction_name": "Ontario",
        "level": "provincial",
        "current_office": "premier",
        "current_title": "Premier of Ontario",
        "party": "PC",
        "in_office_since": date(2018, 6, 29),
        "official_profile_url": "https://www.ontario.ca/page/premier",
        "notes": None,
        "names": ["FORD, DOUG"],
    },
    {
        "person_id": "pol:qc:paul-st-pierre-plamondon",
        "slug": "paul-st-pierre-plamondon",
        "display_name": "Paul St-Pierre Plamondon",
        "jurisdiction": "qc",
        "jurisdiction_name": "Québec",
        "level": "provincial",
        "current_office": "premier",
        "current_title": "Premier of Québec",
        "party": "PQ",
        "in_office_since": date(2026, 10, 21),
        "official_profile_url": "https://www.quebec.ca/premier-ministre/a-propos",
        "notes": None,
        "names": [],
    },
]


class FakeBq:
    def __init__(self, coverage: list[dict[str, Any]] | None = None) -> None:
        self.calls: list[tuple[str, list[Any]]] = []
        self.coverage = coverage

    def query_rows(self, sql: str, *, params: Any = ()) -> Any:
        self.calls.append((sql, list(params)))
        if "FROM `proj.curated.politicians`" in sql:
            return iter(ROSTER)
        if "office_terms" in sql:
            return iter(
                [
                    {
                        "term_id": "t",
                        "office": "premier",
                        "title": "Premier of Ontario",
                        "start_date": date(2018, 6, 29),
                        "end_date": None,
                        "party": "PC",
                        "district": None,
                        "source_url": "https://www.ontario.ca/page/premier",
                    }
                ]
            )
        if "source_coverage" in sql:
            return iter(
                self.coverage
                if self.coverage is not None
                else [
                    {
                        "category": "executive_expenses",
                        "source_key": "on.tmh_expenses",
                        "status": "ingested",
                        "reason": None,
                        "publisher": "Treasury Board Secretariat",
                        "source_url": "https://www.ontario.ca/page/travel-meal-and-hospitality-expenses",
                        "records": 12,
                        "quarantined": 0,
                        "earliest_date": date(2024, 4, 3),
                        "latest_date": date(2026, 3, 1),
                        "next_expected": None,
                        "updated_at": None,
                    },
                    {
                        "category": "member_expenses",
                        "source_key": "on.ola_member_expenses",
                        "status": "blocked",
                        "reason": "ola.org answers scripts with HTTP 403",
                        "publisher": "Legislative Assembly",
                        "source_url": "https://www.ola.org/en/members/expense-disclosure",
                        "records": 0,
                        "quarantined": 0,
                        "earliest_date": None,
                        "latest_date": None,
                        "next_expected": None,
                        "updated_at": None,
                    },
                ]
            )
        if "GROUP BY category, record_type, office" in sql:
            return iter(
                [
                    {
                        "category": "executive_expenses",
                        "record_type": "travel",
                        "office": "premier",
                        "records": 12,
                        "summed_records": 12,
                        "total_cad": Decimal("4321.10"),
                        "cumulative_records": 0,
                        "first_date": date(2024, 4, 3),
                        "last_date": date(2026, 3, 1),
                    }
                ]
            )
        if "LIMIT @lim" in sql:
            return iter(
                [
                    {
                        "category": "executive_expenses",
                        "record_type": "travel",
                        "office": "premier",
                        "event_date": date(2026, 3, 1),
                        "period_start": None,
                        "period_end": None,
                        "fiscal_year": "2025-26",
                        "amount_cad": Decimal("512.00"),
                        "is_cumulative": False,
                        "title": "Meeting in Ottawa",
                        "counterparty": None,
                        "location": "Ottawa",
                        "details": None,
                        "source_publisher": "Treasury Board Secretariat",
                        "source_url": "https://files.ontario.ca/pd_annual_en/2025/fiscal.json",
                        "source_key": "on.tmh_expenses",
                    }
                ]
            )
        return iter([])


def _ctx(bq: FakeBq) -> tuple[agent_tools.ToolContext, list[Any]]:
    events: list[Any] = []
    settings = Settings(gcp_project_id="proj")  # type: ignore[call-arg]
    state = agent_tools.LoopState(conversation_id="c", turn_id="t", question="q")
    ctx = agent_tools.ToolContext(
        bq=bq,  # type: ignore[arg-type]
        openai_client=None,  # type: ignore[arg-type]
        settings=settings,
        state=state,
        emit=events.append,
    )
    return ctx, events


@pytest.fixture(autouse=True)
def _fresh() -> None:
    politician_tools.reset_cache()


@pytest.mark.parametrize(
    ("query", "slug"),
    [
        ("Doug Ford", "doug-ford"),
        ("doug-ford", "doug-ford"),
        ("premier of Ontario", "doug-ford"),
        ("FORD, DOUG", "doug-ford"),
        ("Ford", "doug-ford"),
        ("Paul St Pierre Plamondon", "paul-st-pierre-plamondon"),
        ("premier of Quebec", "paul-st-pierre-plamondon"),
        ("the PM", "mark-carney"),
        ("Prime Minister", "mark-carney"),
    ],
)
def test_resolve(query: str, slug: str) -> None:
    got = politician_tools.resolve(ROSTER, query)
    assert [p["slug"] for p in got] == [slug]


def test_unknown_person_is_no_match_with_roster() -> None:
    ctx, _ = _ctx(FakeBq())
    out = politician_tools.run_politician_profile(ctx=ctx, args={"person": "Pierre Poilievre"})
    assert out["status"] == "no_match"
    assert len(out["people"]) == 3


def test_profile_has_coverage_records_and_honest_gaps() -> None:
    bq = FakeBq()
    ctx, events = _ctx(bq)
    out = politician_tools.run_politician_profile(
        ctx=ctx, args={"person": "Doug Ford", "since": "2024-01-01"}
    )
    assert out["status"] == "ok"
    assert out["records"][0]["source_url"].startswith("https://files.ontario.ca/")
    assert out["totals"][0]["total_cad"] == "4321.10"
    cov = out["coverage"]
    # one source is blocked -> never claim completeness
    assert cov["complete"] is False
    assert "blocks automated access" in cov["note"]
    assert out["categories"]["member_expenses"]["status"] == "blocked"
    assert any(isinstance(e, agent_events.SourceData) for e in events)
    # parameterised: the person and date go in as query parameters, not SQL text
    sql, params = next(c for c in bq.calls if "LIMIT @lim" in c[0])
    assert "doug" not in sql.lower()
    assert any(p.name == "since" and p.value == date(2024, 1, 1) for p in params)


def test_complete_when_every_published_source_is_ingested() -> None:
    cov = [
        {
            "category": "executive_expenses",
            "source_key": "k",
            "status": "ingested",
            "reason": None,
            "publisher": "P",
            "source_url": "https://www.ontario.ca/x",
            "records": 1,
            "quarantined": 0,
            "earliest_date": None,
            "latest_date": None,
            "next_expected": None,
            "updated_at": None,
        },
        {
            "category": "contracts",
            "source_key": "k2",
            "status": "not_published",
            "reason": "none",
            "publisher": "P",
            "source_url": "https://www.ontario.ca/y",
            "records": 0,
            "quarantined": 0,
            "earliest_date": None,
            "latest_date": None,
            "next_expected": None,
            "updated_at": None,
        },
    ]
    ctx, _ = _ctx(FakeBq(coverage=cov))
    out = politician_tools.run_politician_profile(ctx=ctx, args={"person": "doug-ford"})
    assert out["coverage"]["complete"] is True


def test_bad_args() -> None:
    ctx, _ = _ctx(FakeBq())
    assert (
        politician_tools.run_politician_profile(ctx=ctx, args={"person": "x", "category": "nope"})["status"]
        == "tool_error"
    )
    assert (
        politician_tools.run_politician_profile(ctx=ctx, args={"person": "ford", "since": "May"})["status"]
        == "tool_error"
    )


def test_registered_and_always_on() -> None:
    spec = tool_registry.get("politician_profile")
    assert spec is not None and spec.enabled is None
    names = {s["name"] for s in agent_tools.responses_tool_schemas(Settings())}  # type: ignore[call-arg]
    assert "politician_profile" in names


def test_evidence_event_carries_coverage_and_identity() -> None:
    ctx, events = _ctx(FakeBq())
    politician_tools.run_politician_profile(ctx=ctx, args={"person": "Doug Ford"})
    ev = next(e for e in events if isinstance(e, agent_events.SourceData))
    assert ev.request["person"]["current_title"] == "Premier of Ontario"
    assert {s["status"] for s in ev.request["sources_read"]} == {"ingested", "blocked"}
    assert ev.request["sources_read"][0]["latest_date"] == "2026-03-01"
    assert ev.request["records_matched"] == 12
