"""Load the checked-in roster and source registry.

`services/curate/sources/politicians/roster.toml` lists the people (PM +
premiers), their office terms and the exact name spellings each source
uses. One `<jurisdiction>.toml` per jurisdiction lists its sources. TOML
(stdlib `tomllib`), so no new dependency.

`validate` is the mechanical rule behind "every cell is accounted for":
every person x category has at least one source entry, every active
source names an adapter that exists, every non-active source says why,
and every URL is a government URL (`GOVERNMENT_HOSTS`).
"""

from __future__ import annotations

import dataclasses
import importlib
import os
import tomllib
from datetime import date
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from curate.core.politicians.model import (
    CATEGORIES,
    DECLARED_STATUSES,
    Adapter,
    RosterName,
    RosterPerson,
    RosterTerm,
    SourceSpec,
)

ADAPTER_PACKAGE = "curate.core.politicians.adapters"

# Hosts we accept as "government": federal, provincial and territorial
# governments, legislatures, election agencies and officers of the
# legislature. Matched as a suffix of the URL's host.
GOVERNMENT_HOSTS: tuple[str, ...] = (
    "canada.ca",
    "gc.ca",
    "parl.ca",
    "ourcommons.ca",
    "elections.ca",
    "ethicscanada.ca",
    "ethiquecanada.ca",
    "scics.ca",
    # Ontario
    "ontario.ca",
    "ola.org",
    "elections.on.ca",
    "oico.on.ca",
    # Quebec
    "quebec.ca",
    "gouv.qc.ca",
    "assnat.qc.ca",
    "electionsquebec.qc.ca",
    "ced-qc.ca",
    "donneesquebec.ca",
    # Nova Scotia
    "novascotia.ca",
    "nslegislature.ca",
    "electionsnovascotia.ca",
    # New Brunswick
    "gnb.ca",
    "legnb.ca",
    "electionsnb.ca",
    # Manitoba
    "gov.mb.ca",
    "manitoba.ca",
    "electionsmanitoba.ca",
    "ethicsmanitoba.ca",
    # British Columbia
    "gov.bc.ca",
    "leg.bc.ca",
    "electionsbc.gov.bc.ca",
    "openinfo.gov.bc.ca",
    # PEI
    "princeedwardisland.ca",
    "assembly.pe.ca",
    "electionspei.ca",
    # Saskatchewan
    "saskatchewan.ca",
    "legassembly.sk.ca",
    "elections.sk.ca",
    # Alberta
    "alberta.ca",
    "assembly.ab.ca",
    "elections.ab.ca",
    "ethicscommissioner.ab.ca",
    # Newfoundland and Labrador
    "gov.nl.ca",
    "assembly.nl.ca",
    "elections.gov.nl.ca",
    "legislativestandardscomm.gov.nl.ca",
    # Yukon
    "yukon.ca",
    "yukonassembly.ca",
    "electionsyukon.ca",
    "gov.yk.ca",
    # Northwest Territories
    "gov.nt.ca",
    "gnwt.ca",
    "ntlegislativeassembly.ca",
    "electionsnwt.ca",
    # Nunavut
    "gov.nu.ca",
    "assembly.nu.ca",
    "elections.nu.ca",
)

# Files a government posts on a vendor's host. A record read from one is
# kept, but it cites the source's government landing page (`url`), with
# the file itself in `details.file_url`: every link a reader or the agent
# sees is on a government domain (semantic_enrich.core.gov_domains).
GOVERNMENT_FILE_HOSTS: tuple[str, ...] = (
    "gnb.socrata.com",  # New Brunswick's open-data portal
    "ethicsmbblob.blob.core.windows.net",  # Manitoba Ethics Commissioner's filings
    "ntassembly.libguides.com",  # NWT Legislative Library guides
    "libapps.s3.amazonaws.com",  # files attached to those guides
)


def _host_in(url: str, hosts: tuple[str, ...]) -> bool:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return False
    host = (parts.hostname or "").lower()
    return any(host == h or host.endswith("." + h) for h in hosts)


def is_government_url(url: str) -> bool:
    return _host_in(url, GOVERNMENT_HOSTS)


def is_government_file_url(url: str) -> bool:
    """A government's file on a vendor host (see GOVERNMENT_FILE_HOSTS)."""
    return _host_in(url, GOVERNMENT_FILE_HOSTS)


def default_sources_dir() -> Path:
    """`services/curate/sources/politicians`, found from this file (works
    from a checkout and from the container, which copies the service)."""
    env = os.environ.get("CURATE_POLITICIANS_SOURCES_DIR")
    if env:
        return Path(env)
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "sources" / "politicians"
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError("sources/politicians not found above " + str(here))


def _date(v: Any) -> date | None:
    if v is None or v == "":
        return None
    if isinstance(v, date):
        return v
    return date.fromisoformat(str(v))


def load_roster(sources_dir: Path) -> list[RosterPerson]:
    data = tomllib.loads((sources_dir / "roster.toml").read_text())
    people: list[RosterPerson] = []
    for p in data["person"]:
        terms = tuple(
            RosterTerm(
                office=t["office"],
                title=t["title"],
                start=_date(t["start"]) or date.min,
                end=_date(t.get("end")),
                party=t.get("party"),
                district=t.get("district"),
                source_url=t["source_url"],
            )
            for t in p.get("term", [])
        )
        names: tuple[RosterName, ...] = ()  # filled from the sources by attach_names
        people.append(
            RosterPerson(
                slug=p["slug"],
                display_name=p["display_name"],
                jurisdiction=p["jurisdiction"],
                jurisdiction_name=p["jurisdiction_name"],
                level=p["level"],
                office=p["office"],
                title=p["title"],
                party=p.get("party"),
                in_office_since=_date(p.get("in_office_since")),
                official_profile_url=p["official_profile_url"],
                check_url=p["check_url"],
                check_text=p["check_text"],
                people_person_id=p.get("people_person_id"),
                notes=p.get("notes"),
                terms=terms,
                names=names,
            )
        )
    return people


def load_sources(sources_dir: Path) -> list[SourceSpec]:
    specs: list[SourceSpec] = []
    for path in sorted(sources_dir.glob("*.toml")):
        if path.name == "roster.toml":
            continue
        data = tomllib.loads(path.read_text())
        for s in data.get("source", []):
            adapter = s.get("adapter")
            specs.append(
                SourceSpec(
                    key=s["key"],
                    jurisdiction=s.get("jurisdiction", path.stem),
                    person=s["person"],
                    category=s["category"],
                    publisher=s["publisher"],
                    url=s["url"],
                    status=s.get("status", "active" if adapter else "pending"),
                    adapter=adapter,
                    reason=s.get("reason"),
                    next_expected=s.get("next_expected"),
                    params=dict(s.get("params", {})),
                    names=tuple(s.get("names", [])),
                    name_note=s.get("name_note"),
                )
            )
    return specs


def attach_names(people: list[RosterPerson], specs: list[SourceSpec]) -> list[RosterPerson]:
    """Copy each source's `names` onto its person (for politician_names)."""
    out = []
    for p in people:
        names = tuple(
            RosterName(source_key=s.key, raw=n, note=s.name_note)
            for s in specs
            if s.person == p.slug
            for n in s.names
        )
        out.append(dataclasses.replace(p, names=names))
    return out


def resolve_adapter(name: str) -> Adapter:
    module_name, _, func = name.rpartition(".")
    if not module_name or not func:
        raise ValueError(f"adapter must be '<module>.<function>', got {name!r}")
    module = importlib.import_module(f"{ADAPTER_PACKAGE}.{module_name}")
    fn = getattr(module, func, None)
    if fn is None or not callable(fn):
        raise ValueError(f"adapter {name!r} not found in {ADAPTER_PACKAGE}.{module_name}")
    adapter: Adapter = fn
    return adapter


def validate(people: list[RosterPerson], specs: list[SourceSpec]) -> list[str]:
    """Every problem found, as plain sentences. Empty = valid."""
    problems: list[str] = []
    slugs = {p.slug for p in people}
    if len(slugs) != len(people):
        problems.append("duplicate person slug in roster.toml")
    keys = [s.key for s in specs]
    for k in {k for k in keys if keys.count(k) > 1}:
        problems.append(f"duplicate source key {k}")
    for p in people:
        for url in (p.official_profile_url, p.check_url, *(t.source_url for t in p.terms)):
            if not is_government_url(url):
                problems.append(f"{p.slug}: non-government URL {url}")
        if not any(t.office == p.office and t.end is None for t in p.terms):
            problems.append(f"{p.slug}: no open {p.office} term")
    for s in specs:
        if s.person not in slugs:
            problems.append(f"{s.key}: unknown person {s.person}")
        if s.category not in CATEGORIES:
            problems.append(f"{s.key}: unknown category {s.category}")
        if s.status not in DECLARED_STATUSES:
            problems.append(f"{s.key}: unknown status {s.status}")
        if not is_government_url(s.url):
            problems.append(f"{s.key}: non-government URL {s.url}")
        if s.status == "active":
            if not s.adapter:
                problems.append(f"{s.key}: active without an adapter")
            else:
                try:
                    resolve_adapter(s.adapter)
                except (ImportError, ValueError) as exc:
                    problems.append(f"{s.key}: {exc}")
        elif not s.reason:
            problems.append(f"{s.key}: status {s.status} needs a reason")
    for p in people:
        for cat in CATEGORIES:
            if not any(s.person == p.slug and s.category == cat for s in specs):
                problems.append(f"{p.slug} x {cat}: no source entry (add an adapter or a reason)")
    return problems
