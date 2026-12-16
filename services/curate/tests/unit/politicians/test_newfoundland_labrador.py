"""NL adapters on trimmed fixtures (PDF text layers saved as text):
exact names, per-claim and per-transaction rows, contract award rows,
bill sponsors and aggregated contributions."""

from __future__ import annotations

import dataclasses
import hashlib
import json
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import newfoundland_labrador as nl
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "nl"


class FakeHttp:
    """Serves fixture bytes; a PDF url returns `%PDF:<fixture name>`, which
    the patched `pdf_pages` turns back into the saved text pages."""

    def __init__(self, pages: dict[str, bytes]) -> None:
        self.pages = pages
        self.calls: list[str] = []

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        self.calls.append(url)
        if url not in self.pages:
            raise FetchError(url, 404, "not found")
        body = self.pages[url]
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


@pytest.fixture(autouse=True)
def text_pdfs(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake(body: bytes) -> list[str]:
        name = body.decode().removeprefix("%PDF:")
        return (FIX / name).read_text().split("\n\f\n")

    monkeypatch.setattr(nl, "pdf_pages", fake)


def pdf(name: str) -> bytes:
    return f"%PDF:{name}".encode()


def ctx_for(key: str, http: FakeHttp, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    if params:
        spec = dataclasses.replace(spec, params={**spec.params, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


# ── Executive Council expense claims ──

INDEX = "https://www.gov.nl.ca/exec/cabinet/expenseclaims/"
PERIOD = "https://www.gov.nl.ca/exec/cabinet/expenseclaims/ministerial-expense-claims-december-2025-may-2026/"
PERIOD_OLD = (
    "https://www.gov.nl.ca/exec/cabinet/expenseclaims/ministerial-expense-claims-june-2025-november-2025/"
)


def test_expense_claims_per_claim_rows() -> None:
    http = FakeHttp(
        {
            INDEX: (FIX / "claims_index.html").read_bytes(),
            PERIOD: (FIX / "claims_period.html").read_bytes(),
            PERIOD_OLD: b"<table><tr><td><h3>Honourable Somebody Else</h3></td></tr></table>",
            "https://www.gov.nl.ca/exec/files/Wakeham-Tony.pdf": pdf("claims.txt"),
        }
    )
    ctx = ctx_for("nl.executive_expense_claims", http)
    drafts = nl.executive_expense_claims(ctx)
    # periods ending before `since` (Dec 2024 - May 2025) are not fetched
    assert not any("december-1-2024" in c for c in http.calls)
    assert len(drafts) == 18
    assert sum(d.amount or 0 for d in drafts) == Decimal("54496.81")
    first = drafts[0]
    assert (first.event_date, first.amount, first.title) == (
        date(2025, 10, 15),
        Decimal("6264.49"),
        "Premier's Travel to/from Headquarters",
    )
    assert first.locator == "TCMS1295677|15-OCT-2025|$6,264.49"
    assert first.details and first.details["categories"] == {
        "Accommodations": "$2,698.74",
        "Meals & Incidentals": "$576.84",
        "Travel": "$2,988.91",
    }
    payroll = [d for d in drafts if d.locator.startswith("PAYROLL")]
    assert len({d.locator for d in payroll}) == 2  # same reference id, distinct locators
    assert all(d.office == "premier" for d in drafts)
    assert not ctx.quarantined


def test_expense_claims_pdf_must_name_the_person() -> None:
    barbour = "https://www.gov.nl.ca/exec/files/Barbour-Andrea-Dec-2025.pdf"
    http = FakeHttp(
        {
            INDEX: (FIX / "claims_index.html").read_bytes(),
            PERIOD: (FIX / "claims_period.html").read_bytes(),
            PERIOD_OLD: b"",
            barbour: pdf("claims.txt"),  # a file that is really Wakeham's report
        }
    )
    ctx = ctx_for("nl.executive_expense_claims", http)
    ctx.spec = dataclasses.replace(ctx.spec, names=("Honourable Andrea Barbour",))
    with pytest.raises(SourceShapeError):
        nl.executive_expense_claims(ctx)


# ── House of Assembly member expenses ──


def test_house_member_expenses_rows_and_wrapped_lines() -> None:
    member = "https://www.assembly.nl.ca/Members/Expenses/WakehamTonyExp.aspx"
    base = "https://www.assembly.nl.ca/Members/Expenses/Reports"
    http = FakeHttp(
        {
            "https://www.assembly.nl.ca/js/members-expenses.js": (FIX / "members-expenses.js").read_bytes(),
            member: (FIX / "member_page.html").read_bytes(),
            f"{base}/Apr2026-Sept2026/WakehamTonyDetSept2026.pdf": pdf("hoa_det.txt"),
            f"{base}/Apr2025-Mar2026/WakehamTonyDet2025-26.pdf": pdf("hoa_det.txt"),
        }
    )
    ctx = ctx_for("nl.house_member_expenses", http, since_fy="2026-27")
    drafts = nl.house_member_expenses(ctx)
    assert not any("Apr2025" in c for c in http.calls)  # before since_fy
    assert not any("SumSept" in c for c in http.calls)  # summary PDFs are never read
    leases = [
        d
        for d in drafts
        if d.details and d.details["allowance"] == "Office Allowances - Office Accommodations"
    ]
    assert len(leases) == 6
    first = leases[0]
    assert (first.event_date, first.amount) == (date(2026, 4, 1), Decimal("1315.23"))
    assert first.counterparty == "GALEN HOLDINGS LIMITED"
    assert first.title.endswith("located in Stephenville")
    assert first.locator == "2026-27:HOA009770:01-Apr-26:1,315.23"
    assert all(d.office == "member" and d.fiscal_year == "2026-27" for d in drafts)


def test_report_choice_prefers_annual() -> None:
    got = nl._report_choice(
        [
            "Reports/Apr2025-Sept2025/XDetSept2025.pdf",
            "Reports/Apr2025-Mar2026/XDet2025-26.pdf",
            "Reports/Apr2026-Sept2026/XDetSept2026.pdf",
        ]
    )
    assert got == {
        "2025-26": "Reports/Apr2025-Mar2026/XDet2025-26.pdf",
        "2026-27": "Reports/Apr2026-Sept2026/XDetSept2026.pdf",
    }


# ── PPA contract awards ──


def test_procurement_awards_executive_council_rows() -> None:
    files = "https://www.gov.nl.ca/ppa/files"
    http = FakeHttp(
        {
            "https://www.gov.nl.ca/ppa/tenders/awarded/": (FIX / "ppa_index.html").read_bytes(),
            f"{files}/2026-Jan-16-31-Contract-Awards-Report.pdf": pdf("ppa_jan.txt"),
            f"{files}/2026-June-01-15-Contract-Awards-Report.pdf": pdf("ppa_june.txt"),
            f"{files}/2026-Apr-16-30-Contract-Awards-Report.REVISED.pdf": pdf("scanned.txt"),
        }
    )
    ctx = ctx_for("nl.exec_council_contracts", http)
    drafts = nl.procurement_awards(ctx)
    assert f"{files}/2026-Apr-16-30-Contract-Awards-Report.pdf" not in http.calls  # revised replaces it
    assert ctx.quarantined == {"scanned_report_not_read": 1}
    by_no = {d.locator: d for d in drafts}
    assert set(by_no) == {"225025535", "225025723", "226008782", "226008811"}
    cap = by_no["225025723"]
    assert (cap.title, cap.amount, cap.event_date, cap.counterparty) == (
        "Council of Atlantic Premiers (Fees)",
        Decimal("223667.00"),
        date(2026, 1, 28),
        "Council of Atlantic Premiers",
    )
    assert cap.details and cap.details["exemption_clause"] == "6(a)(v) Only one source"
    june = by_no["226008811"]
    assert (june.title, june.event_date, june.location) == (
        "Fortinet 8 Port POE Switch",
        date(2026, 6, 10),
        "St. John's, NL",
    )
    assert all(d.details and d.details["note"].startswith("Department contract") for d in drafts)


def test_us_dates_are_month_first() -> None:
    assert nl._us_or_dmy_date("6/12/2026") == date(2026, 6, 12)
    assert nl._us_or_dmy_date("27-Jan-26") == date(2026, 1, 27)


# ── bills ──


def test_bills_sponsor_must_be_the_person() -> None:
    base = "https://www.assembly.nl.ca/HouseBusiness/Bills/ga51session1/"
    bill = (FIX / "bill2601.html").read_bytes()
    http = FakeHttp(
        {
            base: (FIX / "bills_index.html").read_bytes(),
            f"{base}bill2601.htm": bill,
            f"{base}bill2603.htm": bill.replace(
                b"JOEDY WALL Minister of Social Supports and Well-Being", b"TONY WAKEHAM Premier"
            ),
        }
    )
    drafts = nl.bills(ctx_for("nl.bills", http))
    assert [(d.locator, d.event_date) for d in drafts] == [("ga51session1:3", date(2026, 3, 9))]
    assert drafts[0].title.startswith("Bill 3: Interim Supply Act")


# ── Elections NL ──


def test_candidate_contributions_aggregates_only() -> None:
    http = FakeHttp(
        {
            "https://www.elections.gov.nl.ca/resources/gereports/": (FIX / "ge_reports.html").read_bytes(),
            "https://www.elections.gov.nl.ca/files/Wakeham-Tony.pdf": pdf("statement.txt"),
            "https://www.elections.gov.nl.ca/files/Wakeham-Tony-Greater-Than-100.pdf": pdf("over100.txt"),
        }
    )
    ctx = ctx_for("nl.candidate_contributions", http)
    drafts = nl.candidate_contributions(ctx)
    got = {d.locator: (d.amount, d.is_cumulative) for d in drafts}
    label = "October 14, 2025 General Election"
    assert got[f"statement:{label}:Contributions"] == (Decimal("16079.50"), False)
    assert got[f"statement:{label}:Total Income"] == (Decimal("34366.32"), True)
    assert got[f"over100:{label}:monetary"] == (Decimal("11750.00"), True)
    assert got[f"over100:{label}:in-kind"] == (Decimal("4059.50"), True)
    assert all(d.event_date == date(2025, 10, 14) for d in drafts)
    blob = json.dumps([d.details_json() for d in drafts]) + "".join(d.title for d in drafts)
    for donor in ("Cochrane", "Styles", "Galen Gypsum", "Marine Contrators"):
        assert donor not in blob
