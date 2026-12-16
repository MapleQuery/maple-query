"""Turn the roster + source registry into the five profile tables.

For each active source: run its adapter, turn drafts into records
(deterministic `record_id`, office term by date and office), and write
one coverage row. A source that fails keeps the previous run's records
(`stale`), never an empty success; a source that shrinks past half its
previous size is treated the same way unless `allow_shrink`.
"""

from __future__ import annotations

import dataclasses
import hashlib
import re
import traceback
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import date
from typing import Any

from curate.clients.http import FetchError, HttpClient
from curate.core.names import normalize
from curate.core.politicians.model import (
    AdapterContext,
    Draft,
    RosterPerson,
    RosterTerm,
    SourceShapeError,
    SourceSpec,
)
from curate.core.politicians.registry import is_government_file_url, is_government_url, resolve_adapter
from curate.types import OfficeTerm, Politician, PoliticianName, PoliticianRecord, SourceCoverage

OFFICE_RANK = {"prime_minister": 0, "premier": 0, "minister": 1, "member": 2}
SHRINK_FLOOR = 0.5
SHRINK_MIN_ROWS = 10


class RosterCheckError(RuntimeError):
    """An official page no longer names a person the roster says is in office."""


@dataclass
class ProfileTables:
    politicians: list[Politician] = field(default_factory=list)
    names: list[PoliticianName] = field(default_factory=list)
    terms: list[OfficeTerm] = field(default_factory=list)
    records: list[PoliticianRecord] = field(default_factory=list)
    coverage: list[SourceCoverage] = field(default_factory=list)
    summary: dict[str, Any] = field(default_factory=dict)


def term_id(person: RosterPerson, t: RosterTerm) -> str:
    return f"{person.person_id}:{t.office}:{t.start.isoformat()}"


def record_id(source_key: str, locator: str) -> str:
    return hashlib.sha256(f"{source_key}\x1f{locator}".encode()).hexdigest()


def roster_tables(
    people: list[RosterPerson],
) -> tuple[list[Politician], list[PoliticianName], list[OfficeTerm]]:
    pols: list[Politician] = []
    names: list[PoliticianName] = []
    terms: list[OfficeTerm] = []
    for p in people:
        pols.append(
            Politician(
                person_id=p.person_id,
                slug=p.slug,
                display_name=p.display_name,
                jurisdiction=p.jurisdiction,
                jurisdiction_name=p.jurisdiction_name,
                level=p.level,
                current_office=p.office,
                current_title=p.title,
                party=p.party,
                in_office_since=p.in_office_since,
                official_profile_url=p.official_profile_url,
                roster_check_url=p.check_url,
                roster_check_text=p.check_text,
                people_person_id=p.people_person_id,
                notes=p.notes,
            )
        )
        seen: set[tuple[str, str]] = set()
        for n in p.names:
            if (n.source_key, n.raw) in seen:
                continue
            seen.add((n.source_key, n.raw))
            names.append(PoliticianName(p.person_id, n.source_key, n.raw, normalize(n.raw), n.note))
        for t in p.terms:
            terms.append(
                OfficeTerm(
                    term_id=term_id(p, t),
                    person_id=p.person_id,
                    office=t.office,
                    title=t.title,
                    jurisdiction=p.jurisdiction,
                    start_date=t.start,
                    end_date=t.end,
                    party=t.party,
                    district=t.district,
                    source_url=t.source_url,
                )
            )
    return pols, names, terms


def assign_term(person: RosterPerson, d: date | None, office: str | None) -> RosterTerm | None:
    if d is None:
        return None
    fits = [
        t
        for t in person.terms
        if (office is None or t.office == office) and t.start <= d and (t.end is None or d <= t.end)
    ]
    if not fits:
        return None
    return min(fits, key=lambda t: (OFFICE_RANK.get(t.office, 9), -t.start.toordinal()))


_WS = re.compile(r"\s+")


def _clean(text: str | None, limit: int = 1000) -> str | None:
    if text is None:
        return None
    out = _WS.sub(" ", str(text)).strip()
    return out[:limit] if out else None


def to_records(
    person: RosterPerson, spec: SourceSpec, drafts: Iterable[Draft], ctx: AdapterContext
) -> list[PoliticianRecord]:
    out: list[PoliticianRecord] = []
    seen: dict[str, int] = {}
    for d in drafts:
        if is_government_file_url(d.source_url):
            # Cite the government landing page; keep the vendor-hosted file.
            d = dataclasses.replace(
                d, source_url=spec.url, details={**(d.details or {}), "file_url": d.source_url}
            )
        if not is_government_url(d.source_url):
            ctx.quarantine("non_government_source_url", d.source_url)
            continue
        if not d.locator or not d.title:
            ctx.quarantine("missing_locator_or_title", d.locator or d.title or "")
            continue
        loc = d.locator
        n = seen.get(loc, 0) + 1
        seen[loc] = n
        if n > 1:
            loc = f"{loc}#{n}"  # repeated row in the source: keep it, stably
        when = d.event_date or d.period_end or d.period_start
        term = assign_term(person, when, d.office)
        out.append(
            PoliticianRecord(
                record_id=record_id(spec.key, loc),
                person_id=person.person_id,
                term_id=term_id(person, term) if term else None,
                office=term.office if term else d.office,
                category=spec.category,
                record_type=d.record_type,
                event_date=d.event_date,
                period_start=d.period_start,
                period_end=d.period_end,
                fiscal_year=d.fiscal_year,
                amount_cad=str(d.amount) if d.amount is not None else None,
                is_cumulative=d.is_cumulative,
                title=_clean(d.title, 500) or "",
                counterparty=_clean(d.counterparty, 300),
                location=_clean(d.location, 300),
                details=d.details_json(),
                jurisdiction=person.jurisdiction,
                source_key=spec.key,
                source_publisher=spec.publisher,
                source_url=d.source_url,
                source_file_sha256=d.sha256,
                locator=loc,
                extraction=d.extraction,
            )
        )
    return out


def _dates(records: list[PoliticianRecord]) -> tuple[date | None, date | None]:
    ds = [d for r in records for d in (r.event_date, r.period_start, r.period_end) if d is not None]
    return (min(ds), max(ds)) if ds else (None, None)


def coverage_row(
    person: RosterPerson,
    spec: SourceSpec,
    *,
    status: str,
    reason: str | None,
    records: list[PoliticianRecord],
    quarantined: int,
) -> SourceCoverage:
    first, last = _dates(records)
    return SourceCoverage(
        person_id=person.person_id,
        category=spec.category,
        source_key=spec.key,
        status=status,
        reason=reason,
        publisher=spec.publisher,
        source_url=spec.url,
        records=len(records),
        quarantined=quarantined,
        earliest_date=first,
        latest_date=last,
        next_expected=spec.next_expected,
    )


def check_roster(http: HttpClient, people: list[RosterPerson], log: Any) -> dict[str, str]:
    """Fetch each person's check page. A reachable page that no longer
    names them fails the run; an unreachable one is reported, not fatal
    (government hosts have bad nights)."""
    result: dict[str, str] = {}
    missing: list[str] = []
    for p in people:
        try:
            page = http.get(p.check_url).text()
        except FetchError as exc:
            log.warning("roster_check_unreachable", person=p.slug, url=p.check_url, error=str(exc))
            result[p.slug] = "unreachable"
            continue
        if p.check_text in page:
            result[p.slug] = "verified"
        else:
            missing.append(f"{p.slug}: {p.check_url} no longer contains {p.check_text!r}")
    if missing:
        raise RosterCheckError(
            "roster is out of date; update sources/politicians/roster.toml:\n" + "\n".join(missing)
        )
    return result


def build(
    people: list[RosterPerson],
    specs: list[SourceSpec],
    http: HttpClient,
    *,
    today: date,
    previous: dict[str, list[PoliticianRecord]],
    previous_coverage: dict[tuple[str, str, str], SourceCoverage],
    log: Any,
    only: set[str] | None = None,
    allow_shrink: bool = False,
    roster_check: bool = True,
    adapter_resolver: Callable[[str], Any] = resolve_adapter,
) -> ProfileTables:
    tables = ProfileTables()
    tables.politicians, tables.names, tables.terms = roster_tables(people)
    by_slug = {p.slug: p for p in people}
    tables.summary["roster"] = check_roster(http, people, log) if roster_check else "skipped"
    statuses: dict[str, str] = {}

    for spec in specs:
        person = by_slug[spec.person]
        prev = previous.get(spec.key, [])
        if spec.status != "active":
            tables.coverage.append(
                coverage_row(person, spec, status=spec.status, reason=spec.reason, records=[], quarantined=0)
            )
            statuses[spec.key] = spec.status
            continue
        if only is not None and spec.key not in only:
            # Not selected this run: carry the stored snapshot forward.
            tables.records.extend(prev)
            old = previous_coverage.get((person.person_id, spec.category, spec.key))
            tables.coverage.append(
                old
                or coverage_row(
                    person, spec, status="pending", reason="Not run yet.", records=prev, quarantined=0
                )
            )
            statuses[spec.key] = "carried"
            continue

        assert spec.adapter is not None
        ctx = AdapterContext(http=http, person=person, spec=spec, today=today)
        try:
            drafts = adapter_resolver(spec.adapter)(ctx)
            recs = to_records(person, spec, drafts, ctx)
            if not allow_shrink and len(prev) >= SHRINK_MIN_ROWS and len(recs) < SHRINK_FLOOR * len(prev):
                raise SourceShapeError(
                    f"returned {len(recs)} records against {len(prev)} stored (< {SHRINK_FLOOR:.0%}); "
                    "kept the stored snapshot"
                )
        except Exception as exc:  # any adapter failure: keep the snapshot, mark the source
            # Not absorbed: the source is marked stale/error with the reason,
            # logged with its trace, and counted in the run summary. One
            # broken parser (e.g. pypdf on an HTML error page) must not
            # take down the other 60+ sources.
            why = f"{type(exc).__name__}: {exc}"[:900]
            log.warning(
                "source_failed", source=spec.key, error=why, trace=traceback.format_exc(limit=3)[-1500:]
            )
            refused = isinstance(exc, FetchError) and exc.status == 403
            status = "stale" if prev else ("blocked" if refused else "error")
            if refused:
                why = ("The government site refused the weekly job (HTTP 403 to cloud addresses). " + why)[
                    :900
                ]
            tables.records.extend(prev)
            tables.coverage.append(
                coverage_row(person, spec, status=status, reason=why, records=prev, quarantined=0)
            )
            statuses[spec.key] = status
            continue

        q = sum(ctx.quarantined.values())
        reason: str | None = None
        if not recs:
            reason = str(
                spec.params.get("empty_reason")
                or f"Source read in full; it has no records naming {person.display_name}."
            )
        if q:
            detail = ", ".join(f"{k}={v}" for k, v in sorted(ctx.quarantined.items()))
            reason = ((reason + " ") if reason else "") + f"Quarantined rows: {detail}."
        if ctx.notes:
            log.info("source_notes", source=spec.key, notes=ctx.notes[:10])
        tables.records.extend(recs)
        tables.coverage.append(
            coverage_row(person, spec, status="ingested", reason=reason, records=recs, quarantined=q)
        )
        statuses[spec.key] = "ingested"
        log.info("source_ingested", source=spec.key, records=len(recs), quarantined=q)

    tables.summary["sources"] = statuses
    tables.summary["records"] = len(tables.records)
    return tables
