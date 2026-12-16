"""Nova Scotia adapters on trimmed copies of the real data (ECO expense
Atom feed + a report's saved text layer, House of Assembly SAP monthly
expense exports, bill pages)."""

from __future__ import annotations

import dataclasses
import hashlib
from collections.abc import Callable
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import nova_scotia as ns
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "ns"
Route = bytes | Callable[[], bytes]


def _f(name: str) -> bytes:
    return (FIX / name).read_bytes()


class FakeHttp:
    def __init__(self, routes: dict[str, Route]) -> None:
        self.routes = routes
        self.calls: list[str] = []

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        self.calls.append(url)
        if url not in self.routes:
            raise FetchError(url, 404, "not found")
        route = self.routes[url]
        body = route() if callable(route) else route
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(key: str, http: FakeHttp, names: tuple[str, ...] | None = None, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    spec = dataclasses.replace(
        spec, params={**spec.params, "challenge_pause_s": 0, **params}, names=names or spec.names
    )
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def test_registry_entries_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "ns"]
    people = [p for p in registry.load_roster(d) if p.slug == "tim-houston"]
    assert registry.validate(people, specs) == []


# ── ECO expense reports ──

IGA = "https://notices.novascotia.ca/files/expense-reports/2022-2023/er-m-honourable-tim-houston-intergovernmental-affairs-2022-2023.pdf"


@pytest.fixture
def report_text(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = (FIX / "iga_2022-23.txt").read_text().split("\n\f\n")
    monkeypatch.setattr(ns, "pdf_pages", lambda body: pages if body == b"%PDF iga" else [])


@pytest.mark.usefixtures("report_text")
def test_expense_events_from_report() -> None:
    http = FakeHttp({ns.EXPENSE_FEED: _f("expense_feed.atom"), IGA: b"%PDF iga"})
    ctx = ctx_for("ns.eco_expense_reports", http)
    drafts = ns.eco_expense_reports(ctx)
    assert http.calls == [ns.EXPENSE_FEED, IGA]  # 'Tim Houstonn' and other ministers are not opened
    got = [(d.period_start, d.period_end, d.amount, d.location) for d in drafts]
    assert got == [
        (date(2022, 5, 6), date(2022, 5, 20), Decimal("10237.61"), "Ireland / Scotland / England / France"),
        # no year written: the report's fiscal year places it in 2023
        (date(2023, 1, 31), date(2023, 2, 3), Decimal("2088.64"), "Ottawa, Ontario"),
        (date(2023, 2, 6), date(2023, 2, 8), Decimal("2714.39"), "Ottawa, Ontario"),
    ]
    europe = drafts[0].details or {}
    assert europe["hotel"] == "7008.76"  # four hotels on one trip, summed
    assert europe["portfolio"] == "Intergovernmental Affairs"
    assert (drafts[2].details or {})["air_route"] == "Halifax-Montreal-Ottawa-Toronto-Halifax"  # wrapped
    assert ctx.quarantined["event_without_total"] == 1
    assert len({d.locator for d in drafts}) == 3


@pytest.mark.usefixtures("report_text")
def test_scanned_report_is_quarantined() -> None:
    http = FakeHttp({ns.EXPENSE_FEED: _f("expense_feed.atom"), IGA: b"%PDF scanned"})
    ctx = ctx_for("ns.eco_expense_reports", http)
    assert ns.eco_expense_reports(ctx) == []
    assert ctx.quarantined["scanned_pdf_no_text_layer"] == 1


def test_event_dates() -> None:
    assert ns._event_dates("December 30, 2022 - January 2, 2023") == (date(2022, 12, 30), date(2023, 1, 2))
    assert ns._event_dates("April 5-10, 2025") == (date(2025, 4, 5), date(2025, 4, 10))
    assert ns._event_dates("February 27- March 3", 2024) == (date(2025, 2, 27), date(2025, 3, 3))
    with pytest.raises(ValueError):
        ns._event_dates("November, 2025")


# ── House of Assembly MLA expenses ──

INDEX = f"{ns.NSLEG}/members/governance-and-accountability/expenses"
MONTH = f"{ns.NSLEG}/sites/default/files/pdfs/login/public/{{}}expenses.htm"


def _mla_http(challenges: int = 0) -> FakeHttp:
    left = [challenges]

    def index() -> bytes:
        if left[0]:
            left[0] -= 1
            return b'<html><script src="/TSPD/abc"></script></html>'
        return _f("expenses_index.html")

    return FakeHttp(
        {
            INDEX: index,
            MONTH.format("Jun2025"): _f("Jun2025expenses.htm"),
            MONTH.format("Jul2025"): _f("Jun2025expenses.htm").replace(
                b"<td>* 8000230 PicE", b"<td>* 8000230 Anna"
            ),
            MONTH.format("Apr2026"): _f("Apr2026expenses.htm"),
        }
    )


def test_mla_lines_kept_only_for_months_naming_him() -> None:
    ctx = ctx_for("ns.house_mla_expenses", _mla_http(challenges=2))
    drafts = ns.house_mla_expenses(ctx)
    assert {d.period_start for d in drafts} == {date(2026, 4, 1)}
    # June and July 2025's PicE lines never name him (payroll only): not attributed.
    assert ctx.quarantined["month_without_member_name"] == 2
    assert ctx.quarantined["bad_amount_or_date"] == 1
    by_title = {d.title: d for d in drafts}
    rent = by_title["MLA Living Allowance: TIM HOUSTON RENT"]
    assert (rent.amount, rent.event_date, rent.office) == (Decimal("2150.00"), date(2026, 4, 1), "member")
    reversal = by_title["MOS Oth ER Ben M&S: REVERSE 2025-26 YE PAY ACCRUAL"]
    assert reversal.amount == Decimal("-43.74")  # SAP trailing-minus credit
    assert all(d.locator.startswith("2026-04:PicE - ") for d in drafts)
    assert len({d.locator for d in drafts}) == len(drafts)


def test_mla_persistent_challenge_raises() -> None:
    with pytest.raises(SourceShapeError):
        ns.house_mla_expenses(ctx_for("ns.house_mla_expenses", _mla_http(challenges=99), challenge_retries=3))


# ── Bills ──


def test_government_bills_introduced_by_him() -> None:
    base = f"{ns.NSLEG}/legislative-business/bills-statutes/bills/assembly-65-session-1"
    http = FakeHttp(
        {
            base: _f("bills_session.html"),
            f"{base}/bill-1": _f("bill_1.html"),
            f"{base}/bill-36": _f("bill_36.html"),
        }
    )
    drafts = ns.house_bills(ctx_for("ns.house_bills", http))
    assert [(d.locator, d.event_date) for d in drafts] == [("assembly-65-session-1:1", date(2025, 2, 18))]
    assert drafts[0].details and drafts[0].details["royal_assent"] == date(2025, 3, 26)
    assert f"{base}/bill-240" not in http.calls  # private member's bill not opened
