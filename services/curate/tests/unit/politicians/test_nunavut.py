"""Nunavut adapters on trimmed fixtures (PDF text layers saved as text):
exact names, the report's own fiscal-year column, reconciled totals,
per-trip rows, and the surname-only originator guard."""

from __future__ import annotations

import hashlib
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import nunavut as nu
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "nu"
INDEMNITY = "https://assembly.nu.ca/sites/default/files/2026-05/TD-010-7%282%29-EN-MLA_Indemnity_Report_FY24-25%286th%29.pdf"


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


def ctx_for(key: str, http: FakeHttp, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    if params:
        import dataclasses

        spec = dataclasses.replace(spec, params={**spec.params, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def pages(name: str) -> list[str]:
    return (FIX / name).read_text().split("\n\f\n")


def test_benefits_parse_current_year_column_only() -> None:
    ctx = ctx_for("nu.ministerial_benefits", FakeHttp({}))
    fy, rows = nu.parse_ministerial_benefits(ctx, "\n".join(pages("benefits_2023_24.txt")))
    assert fy == "2023-24"
    keys = [k for k, _, _ in rows]
    assert keys == [
        "temporary_accommodation",
        "home_travel",
        "home_travel",
        "employer_paid_benefits",
        "spousal_travel",
        "entertainment_allowance",
    ]
    assert rows[0][2][0] == "$62,202.50"  # 2023-24, not the 2022-23 column


def test_benefits_records_from_tabled_list(monkeypatch: pytest.MonkeyPatch) -> None:
    benefits_url = "https://assembly.nu.ca/sites/default/files/2025-09/TD-462.pdf"
    listing = (
        '<table><tr class="odd"><td headers="view-field-document-number-table-column" '
        'class="views-field views-field-field-document-number">462-6(2)</td>'
        '<td headers="view-field-td-date-table-column"><time datetime="2025-09-10T13:30:00Z">x</time></td>'
        '<td headers="view-field-originator-table-column">Akeeagok</td>'
        f'<td headers="view-upload-table-column"><a href="{benefits_url}">'
        "2023-2024 Ministerial Benefits Report</a></td>"
        "</tr></table>"
    ).encode()
    empty = b'<table class="views-field-field-document-number"></table>'
    http = FakeHttp(
        {
            f"{nu.TABLED}?tid=215": empty,
            f"{nu.TABLED}?tid=214": empty,
            f"{nu.TABLED}?tid=210": listing,
            benefits_url: b"%PDF",
        }
    )
    monkeypatch.setattr(nu, "pdf_pages", lambda body: pages("benefits_2023_24.txt"))
    ctx = ctx_for("nu.ministerial_benefits", http)
    drafts = nu.ministerial_benefits(ctx)
    got = {d.locator: d.amount for d in drafts}
    assert got == {
        "2023-24:temporary_accommodation": Decimal("62202.50"),
        "2023-24:home_travel": Decimal("34232.75"),
        "2023-24:entertainment_allowance": Decimal("1500.00"),
    }
    home = next(d for d in drafts if d.locator.endswith("home_travel"))
    assert home.details and home.details["own_trips"] == "4"
    assert home.details["dependant_travel_total"] == "$22,964.69"
    assert home.period_end == date(2024, 3, 31)
    assert home.office is None  # the builder files it under his minister term


def test_indemnity_totals_and_trips(monkeypatch: pytest.MonkeyPatch) -> None:
    listing = (
        '<table><tr class="odd"><td headers="view-field-document-number-table-column" '
        'class="views-field views-field-field-document-number">010-7(2)</td>'
        '<td headers="view-field-originator-table-column">Speaker</td>'
        f'<td headers="view-upload-table-column"><a href="{INDEMNITY}">MLA Indemnity Report FY24-25</a></td>'
        '</tr><tr class="even"><td headers="view-field-document-number-table-column">353-6(2)</td>'
        '<td headers="view-upload-table-column"><a href="/x/TD-353-MLA-Indemnity-Report-FY21-22.pdf">'
        "MLA Indemnity Report FY21-22</a></td>"
        "</tr></table>"
    ).encode()
    empty = b'<table class="views-field-field-document-number"></table>'
    http = FakeHttp(
        {
            f"{nu.TABLED}?tid=215": listing,
            f"{nu.TABLED}?tid=214": empty,
            f"{nu.TABLED}?tid=210": empty,
            INDEMNITY: b"%PDF",
        }
    )
    monkeypatch.setattr(nu, "_plain_pages", lambda body: pages("indemnity_plain.txt"))
    monkeypatch.setattr(nu, "pdf_pages", lambda body: pages("indemnity_layout.txt"))
    ctx = ctx_for("nu.mla_indemnity_report", http)
    drafts = nu.mla_indemnity(ctx)
    assert not any("FY21-22" in c for c in http.calls)  # outside since_fy: never fetched
    totals = {
        d.locator: (d.amount, d.is_cumulative) for d in drafts if d.record_type == "member_expense_total"
    }
    assert totals == {
        "2024-25:indemnities_total": (Decimal("276520.60"), True),
        "2024-25:constituency_work_expenses": (Decimal("38981.41"), True),
        "2024-25:house_provided_resources": (Decimal("183977.79"), True),
    }
    trips = [d for d in drafts if d.record_type == "constituency_travel"]
    assert [(d.event_date, d.period_end, d.amount, d.location) for d in trips] == [
        (date(2024, 8, 16), date(2024, 8, 20), Decimal("1850.33"), "Whale Cove"),
        (date(2025, 3, 24), date(2025, 3, 28), Decimal("4048.46"), "Arviat"),
    ]
    assert trips[0].locator == "2024-25:16-Aug-24:20-Aug-24:Arviat:Whale Cove"
    assert all(d.office == "member" for d in drafts)
    assert not ctx.quarantined


def test_indemnity_quarantines_unreconciled_totals() -> None:
    ctx = ctx_for("nu.mla_indemnity_report", FakeHttp({}))
    page = pages("indemnity_plain.txt")[2].replace("Surplus/(Deficit) 7,018.59$", "Surplus/(Deficit) 9.99$")
    out = nu._indemnity_totals(ctx, page, "2024-25", date(2024, 4, 1), date(2025, 3, 31), INDEMNITY, "x", {})
    assert out == []
    assert ctx.quarantined == {"constituency_total_does_not_reconcile": 1}


def _tabled_and_members(members_html: bytes) -> FakeHttp:
    listing = (FIX / "tabled_215.html").read_bytes()
    empty = b'<table class="views-field-field-document-number"></table>'
    return FakeHttp(
        {
            f"{nu.TABLED}?tid=215": listing,
            f"{nu.TABLED}?tid=214": empty,
            f"{nu.ASSEMBLY}/members/mla": members_html,
        }
    )


def test_tabled_documents_by_unique_surname() -> None:
    drafts = nu.tabled_documents(
        ctx_for("nu.tabled_documents", _tabled_and_members((FIX / "members.html").read_bytes()))
    )
    assert len(drafts) == 2
    assert all(d.details and d.details["originator"] == "Main" for d in drafts)
    assert all(
        d.locator.startswith("TD ") and d.source_url.startswith("https://assembly.nu.ca/") for d in drafts
    )


def test_tabled_documents_refuses_ambiguous_surname() -> None:
    members = (FIX / "members.html").read_bytes() + b"|<p>Honourable Jane Main</p>|<p>Constituency: </p>|"
    with pytest.raises(SourceShapeError):
        nu.tabled_documents(ctx_for("nu.tabled_documents", _tabled_and_members(members)))
