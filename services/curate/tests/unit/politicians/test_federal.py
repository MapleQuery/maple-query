"""Federal adapters: House of Commons member expenditures read the
quarter CSV and cite it in one canonical form, whatever case the site
serves the link in (a rerun over the same file writes the same row)."""

from __future__ import annotations

import dataclasses
import hashlib
from datetime import date
from typing import Any

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import federal
from curate.core.politicians.model import AdapterContext

HOUSE = "https://www.ourcommons.ca"
GUID = "2b0d1a58-f2f2-46c1-bdcd-c6076f38a32e"
CANONICAL = f"{HOUSE}/ProactiveDisclosure/en/members/{GUID}/csv"
MEMBERS = (
    '<a aria-label="Members expenditures From October 1, 2025 to December 31, 2025" '
    'href="/ProactiveDisclosure/en/members/2026/3?summaryId=f6e896c2-5420-4609-97d1-35ab8d405d17">Q3</a>'
)
CSV = (
    "Name,Constituency,Caucus,Salaries,Travel,Hospitality,Contracts\n"
    '"Carney, Mark",Nepean,Liberal,"22,443.27",0.00,0.00,"1,000.00"\n'
    '"Someone, Else",Elsewhere,Other,1.00,2.00,3.00,4.00\n'
)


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


def _ctx(http: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == "ca.house_member_expenses")
    spec = dataclasses.replace(spec, params={**spec.params, "since": "2025-04-01"})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2026, 12, 16))


def _run(link_path: str) -> list[Any]:
    quarter = f"{HOUSE}/ProactiveDisclosure/en/members/2026/3?summaryId=f6e896c2-5420-4609-97d1-35ab8d405d17"
    http = FakeHttp(
        {
            f"{HOUSE}/ProactiveDisclosure/en/members": MEMBERS.encode(),
            quarter: f'<a href="{link_path}">CSV</a>'.encode(),
            CANONICAL: CSV.encode(),
        }
    )
    return federal.house_member_expenses(_ctx(http))


def test_house_member_expenses_cites_one_canonical_url_whatever_the_link_case() -> None:
    lower = _run(f"/proactivedisclosure/en/members/{GUID}/csv")
    upper = _run(f"/ProactiveDisclosure/en/members/{GUID.upper()}/csv")
    assert lower == upper
    assert {d.source_url for d in lower} == {CANONICAL}
    got = {d.locator: str(d.amount) for d in lower}
    assert got == {
        "2026Q3:Salaries": "22443.27",
        "2026Q3:Travel": "0.00",
        "2026Q3:Hospitality": "0.00",
        "2026Q3:Contracts": "1000.00",
    }
    assert all(d.period_start == date(2025, 10, 1) and d.fiscal_year == "2025-26" for d in lower)
