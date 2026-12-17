"""Saskatchewan adapters on trimmed fixtures: exact minister cell
(other ministers excluded, joint trips kept and flagged), date ranges as
printed, monthly in-province totals, directive totals, bill sponsors."""

from __future__ import annotations

import dataclasses
import hashlib
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import saskatchewan as sk
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "sk"
OUT_URL = (
    "https://www.saskatchewan.ca/government/budget-planning-and-reporting/public-disclosure-of-ministerial-"
    "travel-and-expenses/public-disclosure-of-out-of-province-ministerial-travel-and-expenses"
)
IN_URL = OUT_URL.replace("out-of-province", "in-province")
IN_PDF = "https://publications.saskatchewan.ca/api/v1/products/129717/formats/156630/download"


class FakeHttp:
    def __init__(self, pages: dict[str, bytes]) -> None:
        self.pages = pages

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        key = f"{url}?{urlencode(params)}" if params else url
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


def test_sk_sources_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "sk"]
    people = [p for p in registry.load_roster(d) if p.slug == "scott-moe"]
    assert registry.validate(people, specs) == []


@pytest.mark.parametrize(
    ("text", "start", "end"),
    [
        ("Nov. 10-12, 2025", date(2025, 11, 10), date(2025, 11, 12)),
        ("Feb. 25 - Mar. 6, 2026", date(2026, 2, 25), date(2026, 3, 6)),
        ("December 16, 2024", date(2024, 12, 16), date(2024, 12, 16)),
        ("Sept. 15\u201117, 2025", date(2025, 9, 15), date(2025, 9, 17)),
        ("March 28 \u2013 April 3, 2025", date(2025, 3, 28), date(2025, 4, 3)),
    ],
)
def test_date_ranges(text: str, start: date, end: date) -> None:
    assert sk.parse_date_range(text) == (start, end)


def test_out_of_province_exact_minister_and_joint_trip() -> None:
    http = FakeHttp({OUT_URL: (FIX / "out_of_province.html").read_bytes()})
    ctx = ctx_for("sk.out_of_province_travel", http)
    drafts = sk.out_of_province_travel(ctx)
    assert [d.locator for d in drafts] == ["format:155074", "format:155075", "format:151112"]
    wash = next(d for d in drafts if d.location == "Washington, DC")
    assert wash.amount == Decimal("9995.00")
    assert (wash.period_start, wash.period_end) == (date(2025, 11, 17), date(2025, 11, 19))
    assert wash.source_url.startswith("https://publications.saskatchewan.ca/api/v1/products/129170/formats/")
    joint = next(d for d in drafts if d.details and d.details.get("joint_trip_with"))
    assert joint.details and joint.details["joint_trip_with"] == ["Hon. Jim Reiter, Deputy Premier"]
    # rows for other ministers are never kept
    assert all("Moe" in str(d.details["minister_as_printed"]) for d in drafts if d.details)


def test_out_of_province_wrong_page_is_shape_error() -> None:
    http = FakeHttp({OUT_URL: b"<html><h2>x</h2><table><tr><td>a</td></tr></table></html>"})
    with pytest.raises(SourceShapeError):
        sk.out_of_province_travel(ctx_for("sk.out_of_province_travel", http))


def test_in_province_monthly_totals(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = (FIX / "in_province_q1_2026_27.txt").read_text().split("\n\f\n")
    monkeypatch.setattr(sk, "pdf_pages", lambda body: pages)
    http = FakeHttp({IN_URL: (FIX / "in_province.html").read_bytes(), IN_PDF: b"%PDF-1.7 fake"})
    drafts = sk.in_province_travel(ctx_for("sk.in_province_travel", http))
    assert [(d.period_start, d.amount) for d in drafts] == [
        (date(2026, 4, 1), Decimal("1040.59")),
        (date(2026, 5, 1), Decimal("142.50")),
        (date(2026, 6, 1), Decimal("837.39")),
    ]
    assert drafts[0].locator == "format:156630:2026-04"
    assert drafts[2].period_end == date(2026, 6, 30)
    assert (
        drafts[1].details and drafts[1].details["Meal Per Diems (personal per diem meal claims)"] == "$89.00"
    )


def test_in_province_page_for_another_minister_is_quarantined(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = [
        (FIX / "in_province_q1_2026_27.txt")
        .read_text()
        .split("\n\f\n")[0]
        .replace("Premier Scott Moe", "Ken Cheveldayoff")
    ]
    monkeypatch.setattr(sk, "pdf_pages", lambda body: pages)
    http = FakeHttp({IN_URL: (FIX / "in_province.html").read_bytes(), IN_PDF: b"%PDF-1.7 fake"})
    ctx = ctx_for("sk.in_province_travel", http)
    assert sk.in_province_travel(ctx) == []
    assert ctx.quarantined["page_names_someone_else"] == 1


def test_accountability_reports(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = (FIX / "accountability_2024_25.txt").read_text().split("\n\f\n")
    name, totals = sk.parse_accountability(pages)
    assert name == "Moe, Scott"
    assert totals["2.1"] == ("TELECOMMUNICATION AND RELATED EXPENSES", "$10,212.29")
    assert totals["3.1"][1] == "$22,837.78"
    index = "https://www.legassembly.sk.ca/mlas/mla-disclosure-statements/"
    report = "https://docs.legassembly.sk.ca/legdocs/AccountabilityReports/2024-25/Moe.pdf"
    monkeypatch.setattr(sk, "pdf_pages", lambda body: pages if body.endswith(b"2024") else [""])
    pages_by_url = {index: (FIX / "disclosure_index.html").read_bytes()}
    for fy in ("2025-26", "2024-25", "2023-24", "2022-23"):
        url = report.replace("2024-25", fy)
        pages_by_url[url] = b"%PDF fake 2024" if fy == "2024-25" else b"%PDF scanned"
    ctx = ctx_for("sk.accountability_reports", FakeHttp(pages_by_url))
    drafts = sk.accountability_reports(ctx)
    assert [(d.locator, d.amount) for d in drafts] == [
        ("2024-25:2.1", Decimal("10212.29")),
        ("2024-25:3.1", Decimal("22837.78")),
    ]
    assert ctx.quarantined["scanned_pdf_no_text_layer"] == 3


def test_progress_of_bills_sponsor() -> None:
    text = (FIX / "progress_of_bills_p1.txt").read_text()
    ctx = ctx_for("sk.progress_of_bills", FakeHttp({}))
    assert sk.parse_progress_of_bills(ctx, [text]) == []  # the premier sponsors none here
    reiter = dataclasses.replace(ctx, spec=dataclasses.replace(ctx.spec, names=("Reiter, Jim",)))
    bills = sk.parse_progress_of_bills(reiter, [text])
    assert [b["number"] for b in bills] == ["63", "64"]
    assert bills[0]["title"] == "The Municipal Employees\u2019 Pension Amendment Act, 2026"
    assert bills[0]["first_reading"] == "Oct 29, 2026"
