"""New Brunswick adapters on trimmed copies of the real data (Socrata
catalog + SODA rows, legnb.ca expense PDFs as saved text, bill pages)."""

from __future__ import annotations

import dataclasses
import hashlib
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import new_brunswick as nb
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "nb"


def _f(name: str) -> bytes:
    return (FIX / name).read_bytes()


class FakeHttp:
    def __init__(self, routes: dict[str, bytes]) -> None:
        self.routes = routes
        self.calls: list[str] = []

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        if params:
            url = url + "?" + "&".join(f"{k}={v}" for k, v in sorted(params.items()))
        self.calls.append(url)
        if url not in self.routes:
            raise FetchError(url, 404, "not found")
        body = self.routes[url]
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(key: str, http: FakeHttp, names: tuple[str, ...] | None = None, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    spec = dataclasses.replace(spec, params={**spec.params, **params}, names=names or spec.names)
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def test_registry_entries_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "nb"]
    people = [p for p in registry.load_roster(d) if p.slug == "susan-holt"]
    assert registry.validate(people, specs) == []


# ── Senior Executive Expenses ──

CATALOG = f"{nb.SOCRATA_CATALOG}?limit=200&q=Senior Executive Expenses"
SODA = f"{nb.GNB_SOCRATA}/resource/eyxp-ix4r.json?$limit=50000"


def test_senior_executive_expenses_exact_name_and_quarantine() -> None:
    http = FakeHttp({CATALOG: _f("catalog.json"), SODA: _f("see_eyxp-ix4r.json")})
    ctx = ctx_for("nb.senior_executive_expenses", http)
    drafts = nb.senior_executive_expenses(ctx)
    # 2021-22 Q1 is before since_year: never fetched. 'Holt, Susanne' is not her.
    assert [c for c in http.calls if "resource" in c] == [SODA]
    assert [(d.amount, d.event_date, d.office) for d in drafts] == [
        (Decimal("297.17"), date(2026, 7, 1), "premier"),
        (Decimal("233.98"), date(2026, 7, 1), "premier"),
    ]
    assert len({d.locator for d in drafts}) == 2  # same claim number, distinct lines
    d = drafts[0]
    assert d.fiscal_year == "2026-27" and d.details and d.details["quarter"] == "2026-27 Q2"
    assert d.title.startswith("Flight from Montreal to Fredericton")
    assert d.locator.startswith("eyxp-ix4r:EXP002019565348:")
    assert ctx.quarantined["bad_date_or_amount"] == 1
    again = nb.senior_executive_expenses(
        ctx_for(
            "nb.senior_executive_expenses",
            FakeHttp({CATALOG: _f("catalog.json"), SODA: _f("see_eyxp-ix4r.json")}),
        )
    )
    assert [x.locator for x in again] == [x.locator for x in drafts]


def test_catalog_without_quarters_raises() -> None:
    http = FakeHttp({CATALOG: b'{"results": []}'})
    with pytest.raises(SourceShapeError):
        nb.senior_executive_expenses(ctx_for("nb.senior_executive_expenses", http))


# ── legnb.ca expense PDFs ──

INDEX = f"{nb.LEGNB}/en/members/expenses"
CONST_26 = f"{nb.LEGNB}/content/members%5Cexpenses%5C2025-2026%5C2025-26_ConstituencyCirconscription.pdf"
MEMB_25 = f"{nb.LEGNB}/content/members%5Cexpenses%5C2024-2025%5C2024-25MembersExpensesFraisDeputes.pdf"
MEMB_26 = f"{nb.LEGNB}/content/members%5Cexpenses%5C2025-2026%5C2025-26_MembersExpensesFraisDeputes.pdf"


class _Page:
    def __init__(self, text: str) -> None:
        self.text = text

    def extract_text(self) -> str:
        return self.text


@pytest.fixture
def pdfs(monkeypatch: pytest.MonkeyPatch) -> FakeHttp:
    """Each fake PDF body is the name of a saved text layer."""

    class Reader:
        def __init__(self, stream: Any) -> None:
            self.pages = [_Page((FIX / stream.read().decode()).read_text())]

    monkeypatch.setattr(nb, "PdfReader", Reader)
    return FakeHttp(
        {
            INDEX: _f("expenses_index.html"),
            CONST_26: b"constituency_2025-26.txt",
            MEMB_25: b"members_2024-25.txt",
            MEMB_26: b"members_2025-26.txt",
        }
    )


def test_constituency_total_exact_name(pdfs: FakeHttp) -> None:
    drafts = nb.legnb_constituency(ctx_for("nb.legnb_constituency", pdfs, since_year=2025))
    assert [(d.locator, d.amount, d.period_end) for d in drafts] == [
        ("2025-26:constituency", Decimal("60338.00"), date(2026, 3, 31))
    ]
    assert not any("Q1-" in c for c in pdfs.calls)  # quarterly files are not read


def test_member_expenses_columns_and_bad_row(pdfs: FakeHttp) -> None:
    ctx = ctx_for("nb.legnb_member_expenses", pdfs, since_year=2024)
    drafts = nb.legnb_member_expenses(ctx)
    by = {d.locator: d for d in drafts}
    assert len(drafts) == 9  # 2024-25 only; Hogan's row is not hers
    assert by["2024-25:kilometric_allowance"].amount == Decimal("279.00")
    assert by["2024-25:sessional_allowance"].amount == Decimal("0.00")
    assert by["2024-25:total"].amount == Decimal("450.00") and by["2024-25:total"].is_cumulative
    assert ctx.quarantined["row_not_nine_columns"] == 1  # her 2025-26 row is malformed


def test_scanned_report_raises(monkeypatch: pytest.MonkeyPatch, pdfs: FakeHttp) -> None:
    class Blank:
        def __init__(self, stream: Any) -> None:
            self.pages = [_Page("")]

    monkeypatch.setattr(nb, "PdfReader", Blank)
    with pytest.raises(SourceShapeError):
        nb.legnb_constituency(ctx_for("nb.legnb_constituency", pdfs, since_year=2025))


# ── Bills ──


def test_bills_sponsor_on_bill_page() -> None:
    base = f"{nb.LEGNB}/en/legislation/bills/61/3"
    http = FakeHttp(
        {
            base: _f("bills_61_3.html"),
            f"{base}/1/an-act-to-perpetuate-a-certain-ancient-right": _f("bill_61_3_1.html"),
            f"{base}/2/" + _f("bills_61_3.html").decode().split("/61/3/2/")[1].split('"')[0]: _f(
                "bill_61_3_2.html"
            ),
        }
    )
    drafts = nb.legnb_bills(ctx_for("nb.legnb_bills", http, sessions=["61/3"]))
    assert [(d.locator, d.event_date, d.office) for d in drafts] == [("61-3:1", date(2026, 10, 20), None)]
    assert drafts[0].details and drafts[0].details["bill_type"] == "Government Bill"
