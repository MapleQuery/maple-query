"""Manitoba adapters on trimmed fixtures: trips attributed by term start
(the previous premier's trips excluded), annual summaries in each year's
format (changeover year quarantined), member amounts by surname+initial,
bill sponsors, gift fields, and the candidate statement lines."""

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
from curate.core.politicians.adapters import manitoba as mb
from curate.core.politicians.model import AdapterContext

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "mb"
BASE = "https://www.gov.mb.ca/minister/premier/reports_expenses/"


class FakeHttp:
    def __init__(self, pages: dict[str, bytes], posts: dict[str, bytes] | None = None) -> None:
        self.pages = pages
        self.posts = posts or {}

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        key = f"{url}?{urlencode(params)}" if params else url
        if key not in self.pages:
            raise FetchError(key, 404, "not found")
        body = self.pages[key]
        return Fetched(key, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, url: str, *, data: Any = None, **k: Any) -> Fetched:
        body = self.posts[f"{url}|{urlencode(data or {})}"]
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(key: str, http: Any, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    if params:
        spec = dataclasses.replace(spec, params={**spec.params, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def test_mb_sources_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "mb"]
    people = [p for p in registry.load_roster(d) if p.slug == "wab-kinew"]
    assert registry.validate(people, specs) == []


@pytest.mark.parametrize(
    ("text", "start", "end"),
    [
        ("April 13-15, 2026", date(2026, 4, 13), date(2026, 4, 15)),
        ("June 18, 2026", date(2026, 6, 18), date(2026, 6, 18)),
        ("Nov 4-7/23", date(2023, 11, 4), date(2023, 11, 7)),
        ("October 22-24/25", date(2025, 10, 22), date(2025, 10, 24)),
    ],
)
def test_trip_dates(text: str, start: date, end: date) -> None:
    assert mb.parse_trip_dates(text) == (start, end)


Q3_2023 = (FIX / "q3_2023_24.html").read_bytes()


def test_premier_trips_by_term_start() -> None:
    index = BASE + "index.html"
    q1 = BASE + "2026_2027/q1.html"
    pages = {
        index: (FIX / "premier_index.html").read_bytes(),
        q1: (FIX / "q1_2026_27.html").read_bytes(),
        BASE + "2026_2027/q1_1.html": (FIX / "q1_1_2026_27.html").read_bytes(),
        BASE + "2026_2027/q1_2.html": b"<table></table>",
        BASE + "2026_2027/q1_3.html": b"<table></table>",
        BASE + "2023_2024/q3.html": Q3_2023,
    }
    drafts = mb.premier_trips(ctx_for("mb.premier_trips", FakeHttp(pages)))
    assert [(d.locator, d.amount) for d in drafts] == [
        ("2023-24Q3#2", Decimal("2602.49")),  # Oct 2-4 was the previous premier's
        ("2026-27Q1#1", Decimal("2090.18")),
        ("2026-27Q1#2", Decimal("1010.67")),
        ("2026-27Q1#3", Decimal("29.50")),
    ]
    ottawa = drafts[1]
    assert ottawa.location == "Ottawa, ON"
    assert ottawa.details and ottawa.details["air_fare"] == "$984.32"
    assert ottawa.source_url == BASE + "2026_2027/q1_1.html"


def test_annual_formats() -> None:
    a = mb.parse_annual((FIX / "ann.txt").read_text())
    assert a["name"] == "THE HONOURABLE WAB KINEW"
    assert a["total"] == "$15,770.50".replace("$", "") or a["total"] == "15,770.50"
    assert a["items"]["Airfare Costs"] == "8,206.96"
    b = mb.parse_annual((FIX / "ann24-25.txt").read_text())
    assert b["total"] == "21,657.06" and b["items"]["Vehicle Costs"] == "0.00"
    assert b["range"] == ("April 1, 2024", "March 31, 2025")
    c = mb.parse_annual((FIX / "ann23.txt").read_text())
    assert c["ranges"] == 2  # Stefanson and Kinew side by side: quarantined by the adapter


def test_amounts_paid_surname_initial() -> None:
    pages = (FIX / "amounts_paid_2025.txt").read_text().split("\n\f\n")
    ctx = ctx_for("mb.amounts_paid", FakeHttp({}))
    t = mb.parse_amounts_paid(ctx, pages)
    assert t["compensation"]["members_indemnity"] == "106,675.05"
    assert t["compensation"]["premier_minister_salary_total"] == "89,394.96"
    assert t["expenses_1"] == {
        "temporary_residence_and_living": "-",
        "commuting": "-",
        "travel": "414.40",
        "constituency_assistant_salaries": "60,744.00",
    }
    assert t["expenses_2"]["total_expenses"] == "132,658.40"
    other = dataclasses.replace(ctx, spec=dataclasses.replace(ctx.spec, names=("Asagwara, U.",)))
    assert mb.parse_amounts_paid(other, pages)["expenses_2"]["total_expenses"] == "146,720.71"


def test_bills_sponsor_cell() -> None:
    url = "https://web2.gov.mb.ca/bills/43-1/index.php"
    http = FakeHttp({url: (FIX / "bills_43-1.html").read_bytes()})
    drafts = mb.bills_sponsored(ctx_for("mb.bills_sponsored", http, sessions=["43-1"]))
    assert [d.title for d in drafts] == [
        "Bill 1: An Act respecting the Administration of Oaths of Office",
        "Bill 2: The Louis Riel Act",
    ]
    assert drafts[1].details and drafts[1].details["enacted"] == "SM 2023, c. 48"
    assert drafts[0].period_start == date(2023, 11, 9)
    assert drafts[1].locator == "43-1:2"


def test_gift_fields_and_filings(monkeypatch: pytest.MonkeyPatch) -> None:
    gift = (FIX / "gift.txt").read_text()
    f = mb.parse_disclosure_pdf(gift)
    assert f["giver"] == "Ebb and Flow First Nation"
    assert f["description"] == "Starblanket"
    assert f["date_received"] == "2026/08/14"
    monkeypatch.setattr(mb, "pdf_pages", lambda body: [gift])
    table = (FIX / "ethics_filings.html").read_bytes()
    gift_url = (
        "https://ethicsmbblob.blob.core.windows.net/gift/"
        "Kinew%20Wab_Fort%20Rouge_2026-10-07T12_26_08.9803808.pdf"
    )
    http = FakeHttp({gift_url: b"%PDF-1.4 fake"}, {f"{mb.ETHICS_POST}|SelectedMember=Kinew%2C+Wab": table})
    drafts = mb.ethics_filings(ctx_for("mb.ethics_filings", http))
    kinds = sorted(d.record_type for d in drafts)
    assert kinds == ["disclosure_statement", "gift"]
    g = next(d for d in drafts if d.record_type == "gift")
    assert g.title == "Gift: Starblanket" and g.event_date == date(2026, 8, 14)
    assert g.counterparty == "Ebb and Flow First Nation"


def test_f922_lines() -> None:
    pages = (FIX / "f922_3420.txt").read_text().split("\n\f\n")
    f = mb.parse_f922(pages)
    assert f["candidate"] == "KINEW, Wab"
    assert f["final"] is True
    assert f["lines"]["310"] == ("Transfers from constituency associations", "29,761.22")
    assert f["lines"]["300"][1] == "0.00"
    assert f["lines"]["400"][1] == "23,088.15"
    assert f["period"] == ("August 01, 2023", "December 04, 2023")
