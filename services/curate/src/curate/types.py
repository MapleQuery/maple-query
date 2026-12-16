"""Row shapes for the curated tables. Field names and order match
infra/terraform/schemas/curated_*.json; tests/unit/test_schema_drift.py
fails if they diverge."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date


@dataclass(frozen=True)
class Person:
    person_id: str
    name: str
    given_name: str | None
    family_name: str | None
    openparliament_url: str
    current_mp: bool
    first_term_start: date | None
    last_term_end: date | None


@dataclass(frozen=True)
class PersonName:
    person_id: str
    name_norm: str
    name_raw: str
    origin: str  # openparliament_name | given_family | alternate_name


@dataclass(frozen=True)
class PersonTerm:
    term_id: str
    person_id: str
    role: str
    start_date: date
    end_date: date | None
    party: str | None
    riding_name: str | None
    province: str | None
    label: str | None


@dataclass
class PersonContribution:
    contribution_key: str
    person_id: str | None
    status: str  # linked | ambiguous
    candidates: list[str]
    match_method: str
    confidence: float
    political_entity: str
    recipient_id: str
    recipient_name: str
    recipient_party: str | None
    electoral_district: str | None
    electoral_event: str | None
    report_date: date | None
    financial_report: str | None
    contributor_type: str
    contributor_name: str | None
    contributor_province: str | None
    contribution_count: int = 0
    monetary_total: str = "0.00"  # NUMERIC as an exact decimal string
    non_monetary_total: str = "0.00"
    first_received: date | None = None
    last_received: date | None = None
    source_object: str = ""


@dataclass(frozen=True)
class PersonExpense:
    expense_key: str
    person_id: str | None
    status: str  # linked | ambiguous
    candidates: list[str]
    match_method: str
    member_name: str
    constituency: str | None
    caucus: str | None
    fiscal_year: str
    quarter: int
    period_start: date
    period_end: date
    salaries: str  # NUMERIC as exact decimal strings
    travel: str
    hospitality: str
    contracts: str
    source_url: str


# ── politician profiles (curate politicians) ──
# Design: docs/design/politician-profiles.md


@dataclass(frozen=True)
class Politician:
    person_id: str
    slug: str
    display_name: str
    jurisdiction: str
    jurisdiction_name: str
    level: str
    current_office: str
    current_title: str
    party: str | None
    in_office_since: date | None
    official_profile_url: str
    roster_check_url: str
    roster_check_text: str
    people_person_id: str | None
    notes: str | None


@dataclass(frozen=True)
class PoliticianName:
    person_id: str
    source_key: str
    name_raw: str
    name_norm: str
    match_note: str | None


@dataclass(frozen=True)
class OfficeTerm:
    term_id: str
    person_id: str
    office: str
    title: str
    jurisdiction: str
    start_date: date
    end_date: date | None
    party: str | None
    district: str | None
    source_url: str


@dataclass(frozen=True)
class PoliticianRecord:
    record_id: str
    person_id: str
    term_id: str | None
    office: str | None
    category: str
    record_type: str
    event_date: date | None
    period_start: date | None
    period_end: date | None
    fiscal_year: str | None
    amount_cad: str | None  # NUMERIC as an exact decimal string
    is_cumulative: bool
    title: str
    counterparty: str | None
    location: str | None
    details: str | None  # JSON object, sorted keys
    jurisdiction: str
    source_key: str
    source_publisher: str
    source_url: str
    source_file_sha256: str | None
    locator: str
    extraction: str


@dataclass(frozen=True)
class SourceCoverage:
    person_id: str
    category: str
    source_key: str
    status: str
    reason: str | None
    publisher: str
    source_url: str
    records: int
    quarantined: int
    earliest_date: date | None
    latest_date: date | None
    next_expected: str | None
