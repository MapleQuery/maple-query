"""The adapter contract for politician profiles.

A source is one entry in `services/curate/sources/politicians/<jur>.toml`.
An *active* source names an adapter: a function
`fetch(ctx: AdapterContext) -> list[Draft]` in
`curate.core.politicians.adapters.<module>`. The adapter fetches the
government file(s), keeps only rows that name the person exactly as
`ctx.names` spells them (never fuzzy), and returns one `Draft` per
record. The builder turns drafts into `PoliticianRecord`s: it assigns
the record id, the office term, and the source's publisher and key.

An adapter never guesses and never drops silently:
- a row it cannot parse goes to `ctx.quarantine(reason, locator)`;
- a source it cannot reach raises `FetchError` (the builder then keeps
  the previous run's records for that source and marks it `stale`);
- a source that answered but is shaped differently than expected raises
  `SourceShapeError` (same handling: stale, never an empty success).
"""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

from curate.clients.http import HttpClient

CATEGORIES: tuple[str, ...] = (
    "executive_expenses",
    "member_expenses",
    "contracts",
    "legislative",
    "contributions",
    "ethics",
)

CATEGORY_LABELS: dict[str, str] = {
    "executive_expenses": "Travel, hospitality and office expenses as premier / prime minister",
    "member_expenses": "Expenses as an elected member (MP / MLA)",
    "contracts": "Contracts awarded by the leader's office (department spending, not personal)",
    "legislative": "Votes and bills",
    "contributions": "Election contributions received (totals; donors never named)",
    "ethics": "Ethics disclosures and gifts",
}

# Coverage statuses. `ingested` = records came from the source this run.
# `stale` = the source failed this run; the previous run's records were
# kept. `error` = failed and nothing earlier to keep.
STATUSES: tuple[str, ...] = ("ingested", "not_published", "blocked", "pending", "stale", "error")
DECLARED_STATUSES: tuple[str, ...] = ("active", "not_published", "blocked", "pending")

EXTRACTIONS: tuple[str, ...] = ("csv", "json", "xml", "html", "pdf_text", "xlsx", "txt")


class SourceShapeError(RuntimeError):
    """The source answered, but not in the shape the adapter reads."""


@dataclass(frozen=True)
class SourceSpec:
    key: str
    jurisdiction: str
    person: str  # roster slug
    category: str
    publisher: str
    url: str  # landing page a reader can visit
    status: str  # active | not_published | blocked | pending
    adapter: str | None = None  # "<module>.<function>"
    reason: str | None = None
    next_expected: str | None = None
    params: dict[str, Any] = field(default_factory=dict)
    names: tuple[str, ...] = ()  # exact spellings this source uses for the person
    name_note: str | None = None  # extra condition the adapter applies (department, district)


@dataclass(frozen=True)
class RosterTerm:
    office: str  # prime_minister | premier | member | minister
    title: str
    start: date
    end: date | None
    party: str | None
    district: str | None
    source_url: str


@dataclass(frozen=True)
class RosterName:
    source_key: str
    raw: str
    note: str | None = None


@dataclass(frozen=True)
class RosterPerson:
    slug: str
    display_name: str
    jurisdiction: str
    jurisdiction_name: str
    level: str
    office: str
    title: str
    party: str | None
    in_office_since: date | None
    official_profile_url: str
    check_url: str
    check_text: str
    people_person_id: str | None
    notes: str | None
    terms: tuple[RosterTerm, ...]
    names: tuple[RosterName, ...]

    @property
    def person_id(self) -> str:
        return f"pol:{self.jurisdiction}:{self.slug}"


@dataclass
class Draft:
    """One record as the adapter read it. `locator` must be unique and
    stable within the source (a reference number, row id, URL + row)."""

    record_type: str
    title: str
    source_url: str
    locator: str
    extraction: str
    event_date: date | None = None
    period_start: date | None = None
    period_end: date | None = None
    fiscal_year: str | None = None
    amount: Decimal | None = None
    is_cumulative: bool = False
    counterparty: str | None = None
    location: str | None = None
    details: dict[str, Any] | None = None
    sha256: str | None = None
    # Which office the record belongs to when the date alone can't say
    # (an MLA expense report dated during a premiership is still an MLA
    # expense). None = the highest office in force on the date.
    office: str | None = None

    def details_json(self) -> str | None:
        if not self.details:
            return None
        clean = {k: v for k, v in self.details.items() if v not in (None, "")}
        return json.dumps(clean, sort_keys=True, ensure_ascii=False, default=str) if clean else None


@dataclass
class AdapterContext:
    http: HttpClient
    person: RosterPerson
    spec: SourceSpec
    today: date
    quarantined: Counter[str] = field(default_factory=Counter)
    notes: list[str] = field(default_factory=list)

    @property
    def names(self) -> list[str]:
        """Exact spellings registered for this source (`names = [...]`)."""
        return list(self.spec.names)

    def name_set(self) -> set[str]:
        """Spellings with whitespace collapsed and case folded: the only
        loosening allowed (sources pad and upper-case inconsistently)."""
        return {squash(n) for n in self.names}

    def matches(self, value: str | None) -> bool:
        return value is not None and squash(value) in self.name_set()

    def quarantine(self, reason: str, locator: str = "") -> None:
        self.quarantined[reason] += 1
        if len(self.notes) < 20:
            self.notes.append(f"{reason}: {locator}"[:300])

    def archive_key(self) -> str:
        return self.spec.key

    def param(self, key: str, default: Any = None) -> Any:
        return self.spec.params.get(key, default)


Adapter = Callable[[AdapterContext], list[Draft]]


def squash(text: str) -> str:
    return " ".join(text.split()).casefold()


def money(text: Any) -> Decimal | None:
    """'$1,234.50' / '1 234,50 $' / '(12.00)' -> Decimal; '' -> None.
    Raises ValueError on anything else, so the caller can quarantine."""
    if text is None:
        return None
    if isinstance(text, (int, float, Decimal)):
        return Decimal(str(text)).quantize(Decimal("0.01"))
    s = str(text).strip().replace("\u00a0", " ").replace("$", "").replace("CAD", "").strip()
    if s in ("", "-", "—", "n/a", "N/A"):
        return None
    neg = s.startswith("(") and s.endswith(")")
    s = s.strip("()").strip()
    if "," in s and "." not in s and s.count(",") == 1 and len(s.split(",")[1].strip()) == 2:
        s = s.replace(" ", "").replace(",", ".")  # French decimal comma
    s = s.replace(",", "").replace(" ", "")
    try:
        value = Decimal(s).quantize(Decimal("0.01"))
    except InvalidOperation as exc:
        raise ValueError(f"not an amount: {text!r}") from exc
    return -value if neg else value
