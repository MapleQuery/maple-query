"""PEI conflict-of-interest disclosure adapter on a saved text layer, and
the Yukon/PEI registry entries (all non-active cells carry a reason)."""

from __future__ import annotations

import dataclasses
import hashlib
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import prince_edward_island as pe
from curate.core.politicians.model import CATEGORIES, AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "pe"


class FakeHttp:
    def __init__(self, pages: dict[str, bytes]) -> None:
        self.pages = pages

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        if url not in self.pages:
            raise FetchError(url, 404, "not found")
        body = self.pages[url]
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(files: list[str], http: FakeHttp, names: tuple[str, ...] | None = None) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == "pe.coi_disclosures")
    spec = dataclasses.replace(spec, params={**spec.params, "files": files}, names=names or spec.names)
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


URL = "https://www.assembly.pe.ca/sites/www.assembly.pe.ca/files/MLA%20Public%20Disclosures/2026/Rob%20Lantz.pdf"


@pytest.fixture(autouse=True)
def text_pdf(monkeypatch: pytest.MonkeyPatch) -> None:
    text = (FIX / "disclosure_2026.txt").read_text().split("\n\f\n")
    monkeypatch.setattr(pe, "pdf_pages", lambda body: text)


def test_disclosure_record_keeps_member_sections_only() -> None:
    drafts = pe.coi_disclosures(ctx_for([URL], FakeHttp({URL: b"%PDF-1.7 fixture"})))
    assert len(drafts) == 1  # gifts are 'Nil': no gift record
    d = drafts[0]
    assert (d.event_date, d.locator, d.record_type) == (
        date(2026, 6, 16),
        "disclosure:2026-06-16",
        "disclosure_statement",
    )
    assert d.details
    assert d.details["gifts and personal benefits"] == "Nil"
    assert d.details["assets"].startswith("49% of shares of Coco Holdings Ltd")
    assert "Century 21" not in (d.details_json() or "")  # spouse page is not kept


def test_other_member_or_challenge_page_raises() -> None:
    with pytest.raises(SourceShapeError):
        pe.coi_disclosures(ctx_for([URL], FakeHttp({URL: b"%PDF-1.7"}), names=("DENNIS KING",)))
    with pytest.raises(SourceShapeError):
        pe.coi_disclosures(ctx_for([URL], FakeHttp({URL: b"<html>Radware Captcha Page</html>"})))


def test_member_sections_parse() -> None:
    page = "ASSETS\n Nil\nGIFTS AND PERSONAL BENEFITS\n Hockey tickets from X\n"
    assert pe.member_sections(page) == {
        "ASSETS": "Nil",
        "GIFTS AND PERSONAL BENEFITS": "Hockey tickets from X",
    }


@pytest.mark.parametrize("jur", ["pe", "yt", "nl", "nt", "nu"])
def test_every_category_accounted_for(jur: str) -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == jur]
    assert {s.category for s in specs} == set(CATEGORIES)
    for s in specs:
        assert registry.is_government_url(s.url), s.key
        if s.status != "active":
            assert s.reason and len(s.reason) > 40, s.key
