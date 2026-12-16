"""NWT adapters on trimmed fixtures: exact name + department/district
matching (never the namesake Rocky Simpson), amounts and dates, stable
locators, quarantine of bad rows."""

from __future__ import annotations

import hashlib
import io
import json
import tempfile
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import openpyxl
import pytest

from curate.clients.http import Downloaded, Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import northwest_territories as nt
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "nt"


class FakeHttp:
    def __init__(self, pages: dict[str, bytes]) -> None:
        self.pages = pages
        self.calls: list[str] = []

    def _key(self, url: str, params: Any) -> str:
        return f"{url}?{urlencode(params)}" if params else url

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        key = self._key(url, params)
        self.calls.append(key)
        if key not in self.pages:
            raise FetchError(key, 404, "not found")
        body = self.pages[key]
        return Fetched(key, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(
        self, url: str, *, data: Any = None, headers: Any = None, archive_as: Any = None
    ) -> Downloaded:
        body = self.get(url).body
        _fd, name = tempfile.mkstemp()
        Path(name).write_bytes(body)
        return Downloaded(url, Path(name), hashlib.sha256(body).hexdigest(), len(body))


def ctx_for(key: str, http: FakeHttp) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def xlsx(rows: list[list[Any]], title: str = "Sheet") -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = title
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ── ministerial travel ──


def test_travel_matches_name_and_department_only() -> None:
    http = FakeHttp({nt.TRAVEL_CSV: (FIX / "travel.csv").read_bytes()})
    ctx = ctx_for("nt.ministerial_travel", http)
    drafts = nt.ministerial_travel(ctx)
    # 'Simpson, Rocky' (no J), ECE-only trips and other ministers are out;
    # the 2023 EIA trip predates the premiership (`since`).
    assert [(d.event_date, d.amount) for d in drafts] == [
        (date(2024, 1, 10), Decimal("5975.02")),
        (date(2026, 9, 13), Decimal("5997.81")),
    ]
    first = drafts[0]
    assert first.period_end == date(2024, 2, 6)
    assert first.title == "DEPT Round up Jan 22-24, 2024"
    assert first.office == "premier"
    assert (
        first.locator
        == "2024-01-10 - 2024-02-06|DEPT Round up Jan 22-24, 2024|Other Canada, Yellowknife|5975.02"
    )
    assert ctx.quarantined == {"bad_date_or_amount": 1}
    # deterministic
    assert [d.locator for d in nt.ministerial_travel(ctx_for("nt.ministerial_travel", http))] == [
        d.locator for d in drafts
    ]


def test_travel_wrong_shape_raises() -> None:
    http = FakeHttp({nt.TRAVEL_CSV: b"a,b\n1,2\n"})
    with pytest.raises(SourceShapeError):
        nt.ministerial_travel(ctx_for("nt.ministerial_travel", http))


# ── contracts ──


HEADER = [
    "Contracting Department",
    "SetID",
    "Contract ID Number",
    "Contract Title\n",
    "Contract \nBIP Community",
    "Contract \nType",
    "Contract \nMethod",
    "Contract Request \nFormat",
    "Contractor \nName",
    "Contract Original \nStart Date",
    "Expiry \nDate",
    "Contract Amount\n(for fiscal reporting period)",
    "Revised Amount\n(for fiscal reporting period)",
]


def _contract_row(dept: str, cid: str, start: date, amount: Any) -> list[Any]:
    return [
        dept,
        "EXE01",
        cid,
        "Air Charter",
        "Yellowknife",
        "Services",
        "Sole Source",
        "-",
        "Air Tindi Ltd.",
        start,
        date(2027, 3, 31),
        amount,
        amount,
    ]


def test_contracts_latest_report_per_year_and_department_filter() -> None:
    base = "https://opendata.gov.nt.ca/r"
    resources = [
        {
            "name": "GNWT Contract Report Apr 1 2023 to March 31 2024",
            "format": "XLSX",
            "url": f"{base}/fy23.xlsx",
        },
        {
            "name": "GNWT Contract Report Apr 1 2026 to June 30 2026",
            "format": "XLSX",
            "url": f"{base}/q1.xlsx",
        },
        {
            "name": "GNWT Contract Report Apr 1 2026 to Sept 30 2026",
            "format": "XLSX",
            "url": f"{base}/q2.xlsx",
        },
        {"name": "Data Dictionary", "format": "XLSX", "url": f"{base}/dict.xlsx"},
    ]
    eia = "Executive and Indigenous Affairs"
    fy23 = xlsx(
        [
            [None],
            HEADER,
            _contract_row(eia, "0001", date(2023, 6, 1), 5000),  # before he took office
            _contract_row(eia, "0002", date(2024, 1, 15), 7000),
        ]
    )
    q2 = xlsx(
        [
            [None],
            HEADER,
            _contract_row(eia, "0000000551", date(2026, 4, 8), 35402),
            _contract_row("Infrastructure", "0009", date(2026, 4, 8), 1),
            _contract_row(eia, "0000000552", date(2026, 4, 9), "n/a?"),
        ]
    )
    http = FakeHttp(
        {
            f"{nt.CKAN}?id=contracts-report": json.dumps(
                {"success": True, "result": {"resources": resources}}
            ).encode(),
            f"{base}/fy23.xlsx": fy23,
            f"{base}/q2.xlsx": q2,
        }
    )
    ctx = ctx_for("nt.eia_contracts", http)
    drafts = nt.contracts(ctx)
    assert f"{base}/q1.xlsx" not in http.calls  # superseded by the later YTD report
    assert [(d.locator, d.amount) for d in drafts] == [
        ("2023-24:EXE01:0002", Decimal("7000.00")),
        ("2026-27:EXE01:0000000551", Decimal("35402.00")),
    ]
    assert drafts[1].counterparty == "Air Tindi Ltd."
    assert drafts[1].details and drafts[1].details["note"] == "Department contract, not personal spending."
    assert ctx.quarantined == {"bad_date_or_amount": 1}


# ── tabled documents ──


def test_tabled_documents_member_page_not_surname() -> None:
    url = f"{nt.ASSEMBLY}/documents-proceedings/tabled-documents"
    http = FakeHttp(
        {
            f"{url}?assembly_session=134&page=0": (FIX / "tabled_p0.html").read_bytes(),
            f"{url}?assembly_session=134&page=1": (FIX / "tabled_p1.html").read_bytes(),
            f"{url}?assembly_session=144&page=0": b"<div>No media found.</div>",
        }
    )
    drafts = nt.tabled_documents(ctx_for("nt.tabled_documents", http))
    assert len(drafts) == 2  # the Rocky Simpson row on page 1 is not his
    assert all(d.locator.startswith("TD ") and d.locator.endswith("-20(1)") for d in drafts)
    assert all(d.source_url.startswith("https://www.ntlegislativeassembly.ca/") for d in drafts)
    assert all(d.event_date is not None for d in drafts)


# ── election contributions ──


def test_contributions_aggregate_without_contributor_names() -> None:
    url = "https://www.electionsnwt.ca/en/files/2023cfrsummariesfinalxlsx"
    head = [
        "Candidate",
        "Electoral District",
        "Contributor",
        "Community",
        "Type",
        "Monetary",
        "Normal",
        "Self-Contribution",
    ]
    body = xlsx(
        [
            head,
            [
                "RJSimpson",
                "Hay River North",
                "RJ Simpson",
                "Hay River",
                "Candidate",
                "Monetary",
                None,
                3051.5,
            ],
            [
                "RJSimpson",
                "Hay River North",
                "Rowes Construction",
                "Hay River",
                "Corporate",
                "Non-Monetary",
                6400,
                None,
            ],
            ["RJSimpson", "Hay River North", "Someone", "Hay River", "Individual", "Monetary", 100, None],
            ["RJSimpson", "Hay River North", "Another", "Hay River", "Individual", "Monetary", 250, None],
            [
                "RSimpson",
                "Hay River South",
                "Demand Distributing",
                "Hay River",
                "Corporate",
                "Monetary",
                500,
                None,
            ],
            [
                "RJSimpson",
                "Hay River South",
                "Wrong district",
                "Hay River",
                "Individual",
                "Monetary",
                999,
                None,
            ],
            ["RJSimpson", "Hay River North", "Bad", "Hay River", "Individual", "Monetary", "lots", None],
        ],
        title="Contributions",
    )
    ctx = ctx_for("nt.election_contributions", FakeHttp({url: body}))
    drafts = nt.election_contributions(ctx)
    got = {
        (d.counterparty, d.details["monetary_or_in_kind"]): (d.amount, d.details["contribution_count"])  # type: ignore[index]
        for d in drafts
    }
    assert got == {
        ("Candidate", "Monetary"): (Decimal("3051.50"), 1),
        ("Corporate", "Non-Monetary"): (Decimal("6400.00"), 1),
        ("Individual", "Monetary"): (Decimal("350.00"), 2),
    }
    blob = json.dumps([d.details_json() for d in drafts]) + "".join(d.title for d in drafts)
    for donor in ("Rowes", "Someone", "Another", "RJ Simpson"):
        assert donor not in blob
    assert ctx.quarantined == {"bad_amount": 1}
    assert all(d.event_date == date(2023, 11, 14) for d in drafts)


# ── disclosure statements ──


def test_disclosure_statements_link_label_and_pdf_check(monkeypatch: pytest.MonkeyPatch) -> None:
    index = "https://ntassembly.libguides.com/c.php?g=719504&p=5140945"
    rj = "https://ntassembly.libguides.com/ld.php?content_id=37898683"
    statement = (FIX / "statement_2026.txt").read_text()
    monkeypatch.setattr(nt, "pdf_pages", lambda body: statement.split("\f"))
    http = FakeHttp({index: (FIX / "guide.html").read_bytes(), rj: b"%PDF-1.4"})
    drafts = nt.disclosure_statements(ctx_for("nt.disclosure_statements", http))
    # Rocky Simpson - Hay River South and McKay - Hay River South are never fetched.
    assert [c for c in http.calls if "ld.php" in c] == [rj]
    assert len(drafts) == 1
    d = drafts[0]
    assert d.event_date == date(2026, 4, 28)
    assert d.locator == "content_id=37898683"
    assert d.details and "Remuneration as MLA/ Premier" in d.details["member_income_sources"]
