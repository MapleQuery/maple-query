"""Alberta adapters on trimmed fixtures: exact 'Smith,Danielle' +
Executive Council (namesakes and other ministries excluded), EDR columns
by header position, sole-source filter, the surname-uniqueness guard for
bill sponsors, and contest totals with no contributor names."""

from __future__ import annotations

import csv
import dataclasses
import io
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.core.politicians import registry
from curate.core.politicians.adapters import alberta as ab
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "ab"


class NoHttp:
    def get(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")

    post = download = get


def ctx_for(key: str, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    if params:
        spec = dataclasses.replace(spec, params={**spec.params, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=NoHttp(), person=person, spec=spec, today=date(2026, 12, 16))  # type: ignore[arg-type]


def test_ab_sources_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "ab"]
    people = [p for p in registry.load_roster(d) if p.slug == "danielle-smith"]
    assert registry.validate(people, specs) == []


GOA = (FIX / "goa_sample.csv").read_text()


def goa_rows() -> Any:
    return iter(list(csv.DictReader(io.StringIO(GOA))))


def test_goa_expenses_exact_name_and_ministry() -> None:
    ctx = ctx_for("ab.goa_expenses")
    drafts = ab.goa_expense_drafts(ctx, goa_rows(), sha="s")
    assert [d.amount for d in drafts] == [Decimal("30.00"), Decimal("440.09")]
    first, second = drafts
    assert second.event_date == date(2025, 6, 4)
    assert second.locator == "receipt:667563"
    assert second.source_url.startswith("http://expenses.alberta.ca/files/CurrentPeriod/")
    assert " " not in second.source_url
    assert first.locator.startswith("row:") and first.source_url == ab.GOA_EXPENSES
    assert all(d.office == "premier" for d in drafts)
    assert ctx.quarantined["bad_date_or_amount"] == 1
    again = ab.goa_expense_drafts(ctx_for("ab.goa_expenses"), goa_rows(), sha="s")
    assert [d.locator for d in again] == [d.locator for d in drafts]


def test_edr_summary_columns_by_header_position() -> None:
    items = dict(ab.parse_edr_summary((FIX / "edr_2027q1_page1.txt").read_text()))
    assert items["Member Travel (Meal Per Diems)"] == {
        "quarter": Decimal("799.99"),
        "to_date": Decimal("799.99"),
    }
    assert items["MLA Parking Cap"] == {"budget": Decimal("900.00")}  # budget only, no spending
    assert items["Fuel and Minor Maintenance"] == {}


def test_edr_without_header_is_shape_error() -> None:
    with pytest.raises(SourceShapeError):
        ab.parse_edr_summary("  MLA Parking Cap - $          $900.00\n")


def test_edr_links_keep_latest_revision() -> None:
    page = (
        '<a href="https://docs.assembly.ab.ca/LADDAR_files/docs/edr/0814_2027Q1_01_edr.pdf">a</a>'
        '<a href="https://docs.assembly.ab.ca/LADDAR_files/docs/edr/0814_2027Q1_02_edr.pdf">b</a>'
        '<a href="https://docs.assembly.ab.ca/LADDAR_files/docs/edr/0814_2025Q4_01_edr.pdf">c</a>'
    )
    links = ab.edr_links(page, 2026)
    assert links == [(2027, 1, "https://docs.assembly.ab.ca/LADDAR_files/docs/edr/0814_2027Q1_02_edr.pdf")]


SOLE = (FIX / "sole_source_sample.csv").read_text()


def test_sole_source_department_and_since() -> None:
    ctx = ctx_for("ab.sole_source_executive_council")
    drafts = ab.sole_source_drafts(ctx, iter(list(csv.DictReader(io.StringIO(SOLE)))), sha="s")
    assert [d.locator for d in drafts] == ["EXC27-572"]
    d = drafts[0]
    assert d.amount == Decimal("60000.00") and d.event_date == date(2026, 8, 10)
    assert d.details and d.details["note"] == "Department contract, not personal spending."
    assert ctx.quarantined["bad_date_or_amount"] == 1


def test_bill_status_parses_sponsor_and_stages() -> None:
    bills = ab.parse_bill_status((FIX / "bsr31-2_p1.txt").read_text())
    by_no = {b["number"]: b for b in bills}
    assert by_no["1"]["sponsor"] == "Smith"
    assert by_no["1"]["title"] == "International Agreements Act"
    assert by_no["2"]["sponsor"] == "Horner"
    assert "First Reading" in by_no["1"]["stages"]


def test_surname_guard() -> None:
    ctx = ctx_for("ab.bill_status")
    ok = "<td>Singh, Mr. Peter</td><td>Smith, Honourable Danielle</td><td>Stephan, Mr. Jason</td>"
    ab.check_unique_surname(ctx, ok, "Smith", "Danielle")
    with pytest.raises(SourceShapeError):
        ab.check_unique_surname(ctx, ok + "<td>Smith, Mr. Mark</td>", "Smith", "Danielle")


def test_contest_reports_and_totals() -> None:
    page = """
    <TR><TD class="ListCellW1" VALIGN=TOP>BRIAN JEAN <BR>Mr. Robert Such, CFO
      <a Onclick="fnShowOFSContributionsXLS(5692, 52, 2);">x</a>
    <TR><TD class="ListCellW2" VALIGN=TOP>DANIELLE SMITH    <BR>Mr. Kenneth Engler, CFO
      <a Onclick="fnShowOFSContributionsXLS(5685, 45, 0);">x</a>
      <a Onclick="fnShowOFSContributionsXLS(5685, 45, 2);">x</a>
    """
    ctx = ctx_for("ab.leadership_contributions")
    assert ab.contest_reports(ctx, page) == [(5685, 45, 2)]

    import openpyxl

    wb = openpyxl.Workbook()
    ws = wb.active
    for row in [
        ("PARTY LEADERSHIP CONTEST",),
        ("DANIELLE SMITH, Leadership Contestant",),
        (None,),
        ("Contributor", "Location", "Cash", "Valued", "Total"),
        ("DONOR A", "CALGARY", 4300.0, 0.0, 4300.0),
        ("DONOR B", "EDMONTON", 255.0, 10.0, 265.0),
        ("Contributions $250.00 and under:", None, None, None, 100.5),
        ("Contributions over $250.00:", None, None, None, 4565.0),
        ("Grand Total:", None, None, None, 4665.5),
    ]:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    s = ab.summarize_contributions_xlsx(buf.getvalue())
    assert s["Grand Total"] == Decimal("4665.50")
    assert s["named_contributors"] == 2 and s["cash"] == Decimal("4555.00")
    assert "DONOR" not in repr({k: v for k, v in s.items() if k != "title_lines"})


def test_parse_mdy() -> None:
    assert ab.parse_mdy("11/21/2022") == date(2022, 11, 21)
    assert ab.parse_mdy("8/10/2026 12:00:00 AM") == date(2026, 8, 10)
    assert ab.parse_mdy("") is None
    with pytest.raises(ValueError):
        ab.parse_mdy("2026-08-10")
