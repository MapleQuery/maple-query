"""Parliament tools over fixture bytes captured from the official sources
(ourcommons.ca members / votes / Hansard XML, parl.ca LEGISinfo JSON;
see tests/fixtures/parliament/): MP lookup and resolution, ballots joined
to divisions, per-party breakdowns, bill status, Hansard speech scanning,
and the tool contract (official URLs only, events, refs, named errors)."""

from __future__ import annotations

import json
import urllib.request
from pathlib import Path
from typing import Any

import pytest

from semantic_enrich.clients.parliament import (
    ParliamentError,
    ParliamentNotFoundError,
    _NoErrorPageRedirect,
)
from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_events, agent_tools, parliament_tools

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "parliament"
OC = "https://www.ourcommons.ca"
LI = "https://www.parl.ca/legisinfo/en"

ROUTES = {
    f"{OC}/Members/en/search/xml": "members_current.xml",
    f"{OC}/Members/en/search/xml?p=*": "members_all.xml",
    f"{OC}/members/en/votes/xml": "votes_45-1.xml",
    f"{OC}/members/en/votes/xml?s=45-1": "votes_45-1.xml",
    f"{OC}/members/en/mark-carney(28286)/votes/xml": "member_votes_carney.xml",
    f"{OC}/members/en/mark-carney(28286)/votes/xml?s=45-1": "member_votes_carney.xml",
    f"{OC}/members/en/pierre-poilievre(25524)/votes/xml": "member_votes_poilievre.xml",
    f"{OC}/members/en/pierre-poilievre(25524)/votes/xml?s=45-1": "member_votes_poilievre.xml",
    f"{OC}/members/en/votes/45/1/147/xml": "division_45-1-147.xml",
    f"{LI}/bills/json?parlsession=45-1": "legisinfo_bills_45-1.json",
    f"{LI}/bill/45-1/c-2/json": "legisinfo_bill_45-1_c-2.json",
    f"{LI}/bill/45-1/c-44/json": "legisinfo_bill_45-1_c-44.json",
    f"{OC}/DocumentViewer/en/house/latest/hansard": "hansard_latest.html",
    f"{OC}/Content/House/451/Debates/182/HAN182-E.XML": "HAN182-E.XML",
    f"{OC}/Content/House/451/Debates/181/HAN181-E.XML": "HAN181-E.XML",
}
# Documents the sites answer with a redirect to their error page.
MISSING_PREFIXES = (f"{OC}/Content/House/451/Debates/", f"{LI}/bill/45-1/")


class FakeParliament:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.fetched: list[str] = []

    def fetch(self, url: str, *, ttl_s: float = 0) -> bytes:
        self.fetched.append(url)
        if self.fail:
            raise ParliamentError("www.ourcommons.ca 503")
        name = ROUTES.get(url)
        if name:
            return (FIXTURES / name).read_bytes()
        if url.startswith(MISSING_PREFIXES):
            raise ParliamentNotFoundError(f"no such document {url}")
        raise AssertionError(f"unexpected fetch {url}")


# ── members ──


def test_find_politician_by_name_riding_and_former() -> None:
    c = FakeParliament()
    carney = parliament_tools.find_politician(c, "Mark Carney")[0]
    assert carney["politician"] == "mark-carney"
    assert carney["person_id"] == "28286"
    assert carney["url"] == f"{OC}/members/en/mark-carney(28286)"
    assert carney["current_mp"] is True
    assert parliament_tools.find_politician(c, "Edmonton Manning")[0]["name"] == "Ziad Aboultaif"
    former = parliament_tools.find_politician(c, "Justin Trudeau")[0]
    assert former["politician"] == "justin-trudeau" and former["current_mp"] is False
    assert former["seat_ended"] == "2025-04-27"
    assert parliament_tools.find_politician(c, "28286")[0]["name"] == "Mark Carney"


@pytest.mark.parametrize("given", ["Mark Carney", "mark-carney", "mark-carney(28286)", "28286", "Carney"])
def test_a_name_slug_or_person_id_resolves_to_the_member(given: str) -> None:
    member, current = parliament_tools.resolve_member(FakeParliament(), given)
    assert member["person_id"] == "28286" and current is True


def test_former_member_resolves_from_the_all_time_list() -> None:
    member, current = parliament_tools.resolve_member(FakeParliament(), "Stephen Harper")
    assert member["person_id"] == "1733" and current is False


def test_an_ambiguous_name_lists_the_candidates() -> None:
    with pytest.raises(parliament_tools.ParliamentArgsError, match=r"more than one MP.*\(\d+\)"):
        parliament_tools.resolve_member(FakeParliament(), "Gill")


def test_an_unknown_name_points_at_find_politician() -> None:
    with pytest.raises(parliament_tools.ParliamentArgsError, match="find_politician"):
        parliament_tools.resolve_member(FakeParliament(), "Nobody Atall")


# ── votes ──


def test_bill_numbers_parse_with_and_without_session() -> None:
    assert parliament_tools.parse_bill("C-4", "45-1") == ("45-1", "C-4")
    assert parliament_tools.parse_bill("44-1/c 21", "45-1") == ("44-1", "C-21")
    with pytest.raises(parliament_tools.ParliamentArgsError):
        parliament_tools.parse_bill("housing", "45-1")


def test_an_mps_ballots_link_to_the_official_division() -> None:
    rows = parliament_tools.parliament_votes(FakeParliament(), politician="Mark Carney", limit=2)
    assert [r["vote"] for r in rows] == ["45-1/250", "45-1/249"]
    assert rows[0]["their_ballot"] == "Yea"
    assert rows[0]["bill"] == "C-44"
    assert rows[0]["url"] == f"{OC}/members/en/votes/45/1/250"


def test_a_ballot_that_does_not_exist_reads_not_recorded() -> None:
    rows = parliament_tools.parliament_votes(FakeParliament(), politician="pierre-poilievre", bill="C-44")
    assert {r["vote"]: r["their_ballot"] for r in rows} == {
        "45-1/250": "Nay",
        "45-1/249": "not recorded",
    }


def test_bill_votes_carry_the_party_breakdown() -> None:
    rows = parliament_tools.parliament_votes(FakeParliament(), bill="C-232")
    assert [r["vote"] for r in rows] == ["45-1/147"]
    # Fixture: 3 Liberal Nay + 1 Liberal Yea, 3 Conservative Yea (+1 paired, not counted), 1 Bloc Nay.
    assert rows[0]["by_party"] == "Liberal: Nay (25% split); Conservative: Yea; Bloc Québécois: Nay"


def test_a_malformed_session_is_a_fixable_error() -> None:
    with pytest.raises(parliament_tools.ParliamentArgsError, match="45-1"):
        parliament_tools.parliament_votes(FakeParliament(), session="2025")


# ── bills ──


def test_bill_by_number_reads_legisinfo() -> None:
    (row,) = parliament_tools.find_bills(FakeParliament(), "C-2")
    assert row["bill"] == "45-1/C-2"
    assert row["short_title"] == "Strong Borders Act"
    assert row["sponsor"] == "Gary Anandasangaree"
    assert row["became_law"] is False
    assert row["introduced"] == "2025-06-03"
    assert row["url"] == f"{LI}/bill/45-1/c-2"


def test_bill_by_title_falls_back_to_the_list_row_when_detail_is_missing() -> None:
    rows = parliament_tools.find_bills(FakeParliament(), "security border")
    by_bill = {r["bill"]: r for r in rows}
    assert rows[0]["bill"] == "45-1/C-2"
    assert by_bill["45-1/C-2"]["sponsor"] == "Gary Anandasangaree"
    assert by_bill["45-1/C-232"]["sponsor"] is None  # detail not served: list row kept
    assert by_bill["45-1/C-232"]["recorded_votes"] == 1


def test_an_unknown_bill_number_is_empty_not_an_error() -> None:
    assert parliament_tools.find_bills(FakeParliament(), "C-999") == []


def test_royal_assent_reads_became_law() -> None:
    rows = parliament_tools.find_bills(FakeParliament(), "Ukrainian heritage")
    assert rows[0]["bill"] == "45-1/S-210" and rows[0]["became_law"] is True


# ── speeches ──


def test_speeches_come_from_hansard_with_anchored_official_links() -> None:
    c = FakeParliament()
    rows, scanned = parliament_tools.politician_speeches(c, politician="Mark Carney", limit=3)
    assert len(rows) == 3 and scanned >= 3
    assert {r["date"] for r in rows} == {"2026-12-09"}
    assert rows[0]["url"].startswith(f"{OC}/DocumentViewer/en/45-1/house/sitting-182/hansard#Int-")
    assert all("openparliament" not in r["url"] for r in rows)
    # Enough speeches in the newest sitting: the scan stops there.
    assert not any("/Debates/181/" in u for u in c.fetched)


def test_speeches_filter_by_subject_across_sittings() -> None:
    c = FakeParliament()
    rows, _ = parliament_tools.politician_speeches(c, politician="pierre-poilievre", query="justice")
    assert rows and all(r["topic"] == "Oral Questions / Justice" for r in rows)
    assert {r["date"] for r in rows} == {"2026-12-08"}
    # Scan is bounded: the newest MAX_SITTINGS_SCANNED sitting numbers, gaps skipped.
    sittings = [u for u in c.fetched if "/Content/House/" in u]
    assert len(sittings) == parliament_tools.MAX_SITTINGS_SCANNED


def test_since_stops_the_scan_at_older_sittings() -> None:
    rows, _ = parliament_tools.politician_speeches(
        FakeParliament(), politician="pierre-poilievre", query="justice", since="2026-12-09"
    )
    assert rows == []


def test_a_short_byline_and_a_resumed_speech_still_count() -> None:
    # 'Hon. Pierre Poilievre' (no office) on an intervention typed
    # Interjection that is in fact his reply to a ministerial statement.
    rows, _ = parliament_tools.politician_speeches(
        FakeParliament(), politician="pierre-poilievre", since="2026-12-09", limit=15
    )
    assert any("national security more seriously" in r["said"] for r in rows)
    assert any(r["topic"] == "Routine Proceedings / Sovereignty, Cybersecurity and AI" for r in rows)


# ── tool contract ──


def _ctx(client: FakeParliament) -> tuple[agent_tools.ToolContext, list[Any]]:
    events: list[Any] = []
    state = agent_tools.LoopState(conversation_id="c", turn_id="t", question="q")
    ctx = agent_tools.ToolContext(
        bq=None,  # type: ignore[arg-type]
        openai_client=None,  # type: ignore[arg-type]
        settings=Settings(),
        state=state,
        emit=events.append,
        parliament=client,
    )
    return ctx, events


def test_tool_records_refs_and_emits_source_data() -> None:
    ctx, events = _ctx(FakeParliament())
    out = agent_tools.run_find_bills(ctx=ctx, args={"query": "C-2"})
    assert out["rows"][0]["sponsor"] == "Gary Anandasangaree"
    assert f"{LI}/bill/45-1/c-2" in ctx.state.parliament_refs
    assert isinstance(events[0], agent_events.SourceData) and events[0].source == "parliament"
    assert events[0].url.startswith("https://www.parl.ca/")
    assert "openparliament" not in json.dumps(out)


def test_every_tool_cites_official_sites_only() -> None:
    ctx, _ = _ctx(FakeParliament())
    outs = [
        agent_tools.run_find_politician(ctx=ctx, args={"query": "Pierre Poilievre"}),
        agent_tools.run_parliament_votes(ctx=ctx, args={"politician": "pierre-poilievre", "bill": "C-44"}),
        agent_tools.run_politician_speeches(ctx=ctx, args={"politician": "Mark Carney", "limit": 2}),
    ]
    assert all(o["status"] == "ok" and o["rows"] for o in outs)
    assert "openparliament" not in json.dumps(outs)
    for url in ctx.state.parliament_refs:
        assert url.startswith((f"{OC}/", f"{LI}/")), url


def test_an_ambiguous_politician_is_a_fixable_error() -> None:
    ctx, _ = _ctx(FakeParliament())
    with pytest.raises(agent_tools.InvalidToolArgsError, match="more than one MP"):
        agent_tools.run_parliament_votes(ctx=ctx, args={"politician": "Gill"})


def test_outage_is_a_named_error() -> None:
    ctx, _ = _ctx(FakeParliament(fail=True))
    out = agent_tools.run_parliament_votes(ctx=ctx, args={"bill": "45-1/C-4"})
    assert out["reason"] == "parliament_unavailable"
    assert "openparliament" not in out["message"]


def test_the_error_page_redirect_is_not_followed() -> None:
    handler = _NoErrorPageRedirect()
    req = urllib.request.Request(f"{LI}/bill/45-1/c-999/json")
    assert (
        handler.redirect_request(
            req, None, 302, "Found", {}, "https://www.parl.ca/ErrorPage/Default.aspx?StatusCode=404"
        )
        is None
    )
