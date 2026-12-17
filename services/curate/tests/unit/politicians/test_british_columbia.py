"""British Columbia adapters on trimmed fixtures: exact-name matching
(namesakes and contributor-side mentions excluded), cumulative LAMC
totals, aggregated contributions with no donor names, stable locators,
quarantine on bad rows."""

from __future__ import annotations

import dataclasses
import hashlib
import io
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import british_columbia as bc
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "bc"


class FakeHttp:
    def __init__(self, pages: dict[str, bytes]) -> None:
        self.pages = pages
        self.calls: list[str] = []

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        key = f"{url}?{urlencode(params)}" if params else url
        self.calls.append(key)
        if key not in self.pages:
            raise FetchError(key, 404, "not found")
        body = self.pages[key]
        return Fetched(key, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(key: str, http: Any, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    if params:
        spec = dataclasses.replace(spec, params={**spec.params, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def test_bc_sources_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "bc"]
    people = [p for p in registry.load_roster(d) if p.slug == "lorne-doerkson"]
    assert registry.validate(people, specs) == []


def test_lamc_row_is_exact_name_and_cumulative() -> None:
    ctx = ctx_for("bc.lamc_quarterly", FakeHttp({}))
    text = (FIX / "lamc_travel_q4_2025_26.txt").read_text()
    url = bc.lamc_url("2025-26", 4, "Combined-MLA-Travel-Disclosures")
    d = bc.parse_lamc(ctx, [text], kind="travel", fy="2025-26", quarter=4, url=url, sha="x")
    assert d is not None
    assert d.amount == Decimal("110058.00")
    assert d.is_cumulative and d.office == "member"
    assert d.locator == "2025-26Q4:travel"
    assert (d.period_start, d.period_end) == (date(2025, 4, 1), date(2026, 3, 31))
    assert d.details and d.details["in_province_travel_costs"] == "50,417"
    # Eby and Dix rows are in the same table and never picked up
    eby = dataclasses.replace(ctx.spec, names=("Eby, David",))
    d2 = bc.parse_lamc(
        dataclasses.replace(ctx, spec=eby), [text], kind="travel", fy="2025-26", quarter=4, url=url, sha="x"
    )
    assert d2 is not None and d2.amount == Decimal("108897.00")


def test_lamc_quarterly_skips_unpublished_quarters(monkeypatch: pytest.MonkeyPatch) -> None:
    text = (FIX / "lamc_travel_q4_2025_26.txt").read_text()
    url = bc.lamc_url("2025-26", 4, "Combined-MLA-Travel-Disclosures")
    monkeypatch.setattr(bc, "pdf_pages", lambda body: [text])
    ctx = ctx_for(
        "bc.lamc_quarterly", FakeHttp({url: b"%PDF-1.6 fake"}), since_fy="2025-26", reports=["travel"]
    )
    drafts = bc.lamc_quarterly(ctx)
    assert [d.locator for d in drafts] == ["2025-26Q4:travel"]


def test_openinfo_keeps_only_exact_individual_name() -> None:
    search = (FIX / "openinfo_search_p1.html").read_bytes()
    stub = (FIX / "openinfo_stub_te43563.html").read_bytes()
    stub_url = (
        "https://docs.openinfo.gov.bc.ca/TE43563_PREMTravel_Expenses_David_Eby_October_December_2025.html"
    )

    def q(name: str, page: int) -> str:
        return f"{bc.OPENINFO_SEARCH}?" + urlencode(
            {
                "id": "1AC51255BC1E4B73821AFC000D639E9B",
                "tab": 1,
                "q": f"travel expense inmeta:individual_name={name}",
                "page": page,
            }
        )

    empty = b'<html>"search_results"</html>'
    pages = {q("Eby, David", 1): search, q("Eby, David", 2): empty, stub_url: stub}
    http = FakeHttp(pages)
    ctx = ctx_for("bc.openinfo_travel", http)
    ctx = dataclasses.replace(ctx, spec=dataclasses.replace(ctx.spec, names=("Eby, David",)))
    drafts = bc.openinfo_travel(ctx)
    assert len(drafts) == 1
    d = drafts[0]
    assert d.locator == "TE43563"
    assert d.period_start == date(2025, 10, 1) and d.period_end == date(2025, 12, 31)
    assert d.office == "premier"
    assert d.source_url.endswith("TE41878_Travel_Expenses_David_Eby_October_December_2025.pdf")
    # Doerkson's own name does not match Eby's stub
    pages2 = {q("Doerkson, Lorne", 1): search, q("Doerkson, Lorne", 2): empty, stub_url: stub}
    assert bc.openinfo_travel(ctx_for("bc.openinfo_travel", FakeHttp(pages2))) == []


def test_openinfo_unexpected_page_is_shape_error() -> None:
    url = f"{bc.OPENINFO_SEARCH}?" + urlencode(
        {
            "id": "1AC51255BC1E4B73821AFC000D639E9B",
            "tab": 1,
            "q": "travel expense inmeta:individual_name=Doerkson, Lorne",
            "page": 1,
        }
    )
    with pytest.raises(SourceShapeError):
        bc.openinfo_travel(ctx_for("bc.openinfo_travel", FakeHttp({url: b"<html>maintenance</html>"})))


SA1 = (FIX / "sa1_sample.txt").read_text()


def test_frpc_aggregates_by_filer_never_names_donors() -> None:
    ctx = ctx_for("bc.electionsbc_contributions", FakeHttp({}))
    groups = bc.aggregate_frpc(ctx, bc.frpc_rows(io.StringIO(SA1)))
    drafts = bc.frpc_drafts(groups, sha="s")
    by_title = {d.title: d for d in drafts}
    assert len(drafts) == 3  # 2024 individuals, 2024 anonymous, 2020 individuals
    ind24 = next(d for d in drafts if "2024" in d.title and "individuals" in d.title)
    assert ind24.amount == Decimal("1300.00")
    assert ind24.details and ind24.details["contribution_count"] == 2
    assert ctx.quarantined["bad_amount_or_date"] == 1
    blob = repr([dataclasses.asdict(d) for d in drafts])
    assert "PERSON" not in blob and "LORNA" not in blob
    # same input, same locators
    again = bc.frpc_drafts(bc.aggregate_frpc(ctx, bc.frpc_rows(io.StringIO(SA1))), sha="s")
    assert [d.locator for d in again] == [d.locator for d in drafts]
    assert set(by_title)


def test_frpc_without_header_is_shape_error() -> None:
    with pytest.raises(SourceShapeError):
        bc.frpc_rows(io.StringIO("Provincial Political Contributions\r\nnothing here\r\n"))


def test_coi_links_and_statement_dates(monkeypatch: pytest.MonkeyPatch) -> None:
    index = (FIX / "coi_index.html").read_text()
    ctx = ctx_for("bc.coi_statements", FakeHttp({}))
    links = bc.coi_links(ctx, index)
    assert [label for label, _ in links] == [
        "Public disclosure statement 2025",
        "Public disclosure statement 2026",
    ]
    pdf_url = bc.lims_pdf_url(links[1][1])
    assert pdf_url.startswith("https://api.lims.leg.bc.ca/pdms/file/content-committees/")
    text = (FIX / "coi_doerkson_2026.txt").read_text()
    monkeypatch.setattr(bc, "pdf_pages", lambda body: [text])
    pages = {ctx.param("index_url"): index.encode()}
    for _label, href in links:
        pages[bc.lims_pdf_url(href)] = b"%PDF-1.6 fake"
    drafts = bc.coi_statements(ctx_for("bc.coi_statements", FakeHttp(pages)))
    assert len(drafts) == 2
    assert drafts[1].event_date == date(2026, 2, 18)
    assert drafts[1].details and drafts[1].details["filed"] == date(2026, 5, 26)


def test_lims_bills_matches_member_alias_only() -> None:
    pages = {
        f"{bc.LIMS}/lims/parliaments": (FIX / "parliaments.json").read_bytes(),
        f"{bc.LIMS}/pdms/bills/progress-of-bills/206": (FIX / "bills_206.json").read_bytes(),
    }
    http = FakeHttp(pages)
    ctx = ctx_for("bc.lims_bills", http, since="2026-02-13")
    drafts = bc.lims_bills(ctx)
    assert [d.title for d in drafts] == ["Bill 247: Crown Land and Financial Transparency Act"]
    assert drafts[0].locator == "206:2473"
    assert drafts[0].event_date == date(2026, 5, 26)
    assert drafts[0].source_url.endswith("/ldp/43rd2nd/1st_read/m247-1.htm")
