"""Quebec adapters on trimmed copies of the real pages and files
(assnat.qc.ca forms, SEAO OCDS JSON, Élections Québec CSV, CED PDFs as
saved text layers)."""

from __future__ import annotations

import dataclasses
import hashlib
import json
from collections.abc import Callable
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Downloaded, Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import quebec as qc
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "qc"
Route = bytes | Callable[..., bytes]


def _f(name: str) -> bytes:
    return (FIX / name).read_bytes()


class FakeHttp:
    def __init__(self, routes: dict[str, Route], tmp: Path | None = None) -> None:
        self.routes = routes
        self.tmp = tmp
        self.calls: list[str] = []

    def _body(self, url: str, payload: Any = None) -> bytes:
        self.calls.append(url)
        if url not in self.routes:
            raise FetchError(url, 404, "not found")
        route = self.routes[url]
        return route(payload) if callable(route) else route

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        if params:
            url = url + "?" + "&".join(f"{k}={v}" for k, v in sorted(params.items()))
        body = self._body(url)
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(
        self, url: str, *, data: Any = None, json: Any = None, headers: Any = None, archive_as: Any = None
    ) -> Fetched:
        body = self._body(url, data if data is not None else json)
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def download(self, url: str, *, archive_as: Any = None, **k: Any) -> Downloaded:
        assert self.tmp is not None
        body = self._body(url)
        path = self.tmp / hashlib.sha256(url.encode()).hexdigest()[:12]
        path.write_bytes(body)
        return Downloaded(url, path, hashlib.sha256(body).hexdigest(), len(body))


def ctx_for(key: str, http: FakeHttp, names: tuple[str, ...] | None = None, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    spec = dataclasses.replace(spec, params={**spec.params, **params}, names=names or spec.names)
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def test_registry_entries_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "qc"]
    people = [p for p in registry.load_roster(d) if p.slug == specs[0].person]
    assert registry.validate(people, specs) == []
    exec_ = next(s for s in specs if s.key == "qc.mce_premier_expenses")
    assert exec_.status == "not_published" and exec_.next_expected


# ── MNA expenses ──

DEP = f"{qc.ASSNAT}/en/deputes/st-pierre-plamondon-paul-19289/depenses.html"


def test_member_expenses_lines_cumulative_parents_and_bad_amount() -> None:
    page = _f("depenses_2025.html")
    ctx = ctx_for("qc.assnat_member_expenses", FakeHttp({DEP: page}), since_year=2025)
    drafts = qc.assnat_member_expenses(ctx)
    by = {d.locator: d for d in drafts}
    housing = next(d for d in drafts if d.title.startswith("Frais de logement"))
    assert (housing.amount, housing.fiscal_year, housing.period_start) == (
        Decimal("18600.00"),
        "2025-26",
        date(2025, 4, 1),
    )
    parent = by[
        "2025-26:Research and Support Service Expenses:Budget de fonctionnement du service de recherche"
    ]
    assert parent.amount == Decimal("29249.53") and parent.is_cumulative
    assert ctx.quarantined["bad_amount"] == 1  # 'n/d $'
    again = qc.assnat_member_expenses(
        ctx_for("qc.assnat_member_expenses", FakeHttp({DEP: page}), since_year=2025)
    )
    assert [d.locator for d in drafts] == [d.locator for d in again]
    assert len(by) == len(drafts)


def test_member_expenses_wrong_year_shown_raises() -> None:
    page = _f("depenses_2025.html")
    http = FakeHttp({DEP: lambda data: page if data is None else page.replace(b'selected="selected" ', b"")})
    with pytest.raises(SourceShapeError):
        qc.assnat_member_expenses(ctx_for("qc.assnat_member_expenses", http, since_year=2025))


# ── Bills ──

BILLS = f"{qc.ASSNAT}/en/deputes/st-pierre-plamondon-paul-19289/projetsDeLoi.html"
BILL_220 = f"{qc.ASSNAT}/en/travaux-parlementaires/projets-loi/projet-loi-220-43-1.html"


def _bills_http() -> FakeHttp:
    return FakeHttp(
        {
            BILLS: lambda data: _f("bills_get.html") if data is None else _f("bills_all.html"),
            BILL_220: _f("bill_220.html"),
        }
    )


def test_bills_sponsor_confirmed_on_bill_page() -> None:
    drafts = qc.assnat_bills(ctx_for("qc.assnat_bills", _bills_http()))
    assert [(d.locator, d.event_date, d.office) for d in drafts] == [("43-1:220", date(2025, 5, 20), None)]
    ctx = ctx_for("qc.assnat_bills", _bills_http(), names=("St-Pierre, Paul",))
    assert qc.assnat_bills(ctx) == []
    assert ctx.quarantined["sponsor_not_matched_on_bill_page"] == 1


# ── SEAO ──


def _seao_http(tmp: Path) -> FakeHttp:
    url = (
        "https://www.donneesquebec.ca/recherche/dataset/x/resource/y/download/mensuel_20261101_20261130.json"
    )
    old = (
        "https://www.donneesquebec.ca/recherche/dataset/x/resource/z/download/mensuel_20250101_20250131.json"
    )
    pkg = json.dumps({"success": True, "result": {"resources": [{"url": url}, {"url": old}]}}).encode()
    return FakeHttp({f"{qc.CKAN_QC}?id={qc.SEAO_PACKAGE}": pkg, url: _f("seao_mensuel.json")}, tmp)


def test_seao_keeps_mce_awards_since_date(tmp_path: Path) -> None:
    http = _seao_http(tmp_path)
    drafts = qc.seao_contracts(ctx_for("qc.seao_mce_contracts", http, since="2026-10-01"))
    assert [(d.locator, d.event_date) for d in drafts] == [
        ("ocds-ec9k95-20180794:20175269", date(2026, 10, 7))
    ]
    assert drafts[0].details and drafts[0].details["note"] == "Department contract, not personal spending."
    assert drafts[0].amount is not None and drafts[0].amount > 0
    assert len(http.calls) == 2  # the January 2025 file ends before `since`: never downloaded
    assert list(tmp_path.iterdir()) == []  # big file removed


# ── Élections Québec ──


def test_contributions_aggregate_candidate_rows_only(tmp_path: Path) -> None:
    http = FakeHttp({qc.EQ_CSV: _f("contributions.csv")}, tmp_path)
    ctx = ctx_for("qc.electionsquebec_contributions", http, url=qc.EQ_CSV)
    drafts = qc.electionsquebec_contributions(ctx)
    got = {(d.fiscal_year, d.amount, d.details["donor_rows"]) for d in drafts}  # type: ignore[index]
    # 3 good rows of 2020 (+1 unparseable), 1 of 2021; his own donation to the party is not his campaign.
    assert got == {("2020", Decimal("250.00"), 3), ("2021", Decimal("20.00"), 1)}
    assert ctx.quarantined["bad_amount"] == 1
    assert all(d.event_date == date(2020, 10, 9) for d in drafts)
    assert "Donateur" not in "".join(d.details_json() or "" for d in drafts)
    assert list(tmp_path.iterdir()) == []


# ── Ethics Commissioner ──

DECL_INDEX = "https://www.ced-qc.ca/fr/registres-publics/sommaires-des-declarations-des-interets-personnels/22-membres-du-conseil-executif-et-deputes"
GIFT_INDEX = "https://www.ced-qc.ca/fr/registres-publics/dons-marques-d-hospitalite-et-autres-avantages/20-membres-du-conseil-executif-et-deputes"


@pytest.fixture
def text_pdfs(monkeypatch: pytest.MonkeyPatch) -> None:
    texts = {
        b"DECL": (FIX / "ced_declaration.txt").read_text().split("\n\f\n"),
        b"GIFT": (FIX / "ced_gift.txt").read_text().split("\n\f\n"),
        b"OTHER": ["   A     Membre :      " + " " * 40 + "PAUL ST-PIERRE\n" + "x" * 300],
    }
    monkeypatch.setattr(qc, "pdf_pages", lambda body: texts[body])


def _doc(n: int) -> str:
    return f"https://www.ced-qc.ca/fr/document/{n}"


@pytest.mark.usefixtures("text_pdfs")
def test_declaration_summary_sections() -> None:
    http = FakeHttp({DECL_INDEX: _f("ced_index.html"), _doc(3040): b"DECL", _doc(9001): b"OTHER"})
    ctx = ctx_for("qc.ced_declarations", http)
    drafts = qc.ced_declarations(ctx)
    assert [(d.locator, d.event_date) for d in drafts] == [("doc:3040", date(2026, 6, 4))]
    det = drafts[0].details or {}
    assert det["professional_or_business_activity"] == (
        "Location d\u2019immeubles à des fins résidentielles et agricoles, à son propre compte."
    )
    assert det["property_subject_to_expropriation"] == "Ne s\u2019applique pas."
    assert ctx.quarantined["member_not_matched_in_pdf"] == 1  # doc 9001 names someone else
    assert _doc(9002) not in http.calls  # the namesake's entry is never opened


@pytest.mark.usefixtures("text_pdfs")
def test_gift_declaration_fields() -> None:
    http = FakeHttp({GIFT_INDEX: _f("ced_gifts_index.html"), _doc(2624): b"GIFT"})
    drafts = qc.ced_gifts(ctx_for("qc.ced_gifts", http))
    assert len(drafts) == 1
    g = drafts[0]
    assert (g.locator, g.event_date, g.counterparty) == (
        "doc:2624",
        date(2024, 9, 13),
        "Fondation des artistes",
    )
    assert g.title.startswith("Billet pour la 4e édition du Défi Impro")
    assert g.details and g.details["declared_on"] == date(2024, 11, 6)
    assert _doc(9003) not in http.calls


def test_index_that_is_not_a_register_raises() -> None:
    http = FakeHttp({GIFT_INDEX: b"<html>maintenance</html>"})
    with pytest.raises(SourceShapeError):
        qc.ced_gifts(ctx_for("qc.ced_gifts", http))


def test_fixture_dir_has_no_large_files() -> None:
    assert all(p.stat().st_size < 12_000 for p in FIX.iterdir())
