"""Pure value parsing and name keys.

Every function here is deterministic and total: it returns a value or
raises `ParseError`, never guesses. The agent's facts tools carry a copy
of `org_key` / `person_key` (semantic_enrich.core.facts_names); both
copies are pinned to the same fixture file,
`services/facts-load/tests/fixtures/name_keys.json`, so they cannot drift.
"""

from __future__ import annotations

import re
import unicodedata
from datetime import date
from decimal import Decimal, InvalidOperation


class ParseError(ValueError):
    """A non-empty value that does not have the column's type."""


# ── names ──

# Abbreviations folded to one spelling, then legal-form words dropped
# from the end: "McKinsey & Co. Canada Inc." and "MCKINSEY AND COMPANY
# CANADA" share a key. "Canada" is kept: it is part of many names (Bell
# Canada) and a different legal entity from the global firm.
_ORG_TOKEN_MAP = {
    "CO": "COMPANY",
    "CIE": "COMPAGNIE",
    "CORP": "CORPORATION",
    "INC": "INCORPORATED",
    "LTD": "LIMITED",
    "LTEE": "LIMITEE",
    "INTL": "INTERNATIONAL",
    "ASSN": "ASSOCIATION",
    "ASSOC": "ASSOCIATION",
    "DEPT": "DEPARTMENT",
    "UNIV": "UNIVERSITY",
}
_ORG_LEGAL_SUFFIX = frozenset(
    {
        "INCORPORATED",
        "LIMITED",
        "LIMITEE",
        "CORPORATION",
        "LLC",
        "LLP",
        "LP",
        "ULC",
        "PLC",
        "SENC",
        "SENCRL",
        "SRL",
        "GP",
        "INCORPOREE",
    }
)
_PERSON_TITLES = frozenset(
    {
        "THE",
        "RIGHT",
        "RT",
        "HONOURABLE",
        "HONORABLE",
        "HON",
        "TRES",
        "LHONORABLE",
        "DR",
        "MR",
        "MRS",
        "MS",
        "MME",
        "MP",
        "PC",
        "CP",
        "QC",
        "KC",
    }
)


def _fold(text: str) -> str:
    """Uppercase ASCII, accents removed, '&' as AND, punctuation as space."""
    decomposed = unicodedata.normalize("NFKD", text)
    ascii_only = "".join(c for c in decomposed if not unicodedata.combining(c))
    upper = ascii_only.upper().replace("&", " AND ").replace("+", " AND ")
    # Apostrophes join ("O'Brien" -> OBRIEN); other punctuation splits.
    upper = re.sub("['\u2019`]", "", upper)
    return re.sub(r"[^A-Z0-9]+", " ", upper).strip()


def _join_initials(tokens: list[str]) -> list[str]:
    """Runs of single letters are one abbreviation: "G P" (from G.P.) -> GP."""
    out: list[str] = []
    run = ""
    for t in tokens:
        if len(t) == 1 and t.isalpha():
            run += t
            continue
        if run:
            out.append(run)
            run = ""
        out.append(t)
    if run:
        out.append(run)
    return out


def org_key(name: str | None) -> str | None:
    """Deterministic key for an organisation name. None for blank input."""
    if name is None:
        return None
    tokens = [_ORG_TOKEN_MAP.get(t, t) for t in _join_initials(_fold(name).split())]
    if tokens and tokens[0] == "THE" and len(tokens) > 1:
        tokens = tokens[1:]
    while len(tokens) > 1 and tokens[-1] in _ORG_LEGAL_SUFFIX:
        tokens.pop()
    return " ".join(tokens) or None


def person_key(name: str | None) -> str | None:
    """Deterministic key for a person as the disclosures write them:
    "Carney, Right Honourable Mark" -> "MARK CARNEY". Titles dropped,
    "Last, First" reordered."""
    if name is None:
        return None
    parts = [p.strip() for p in name.split(",") if p.strip()]
    if len(parts) == 2:
        name = f"{parts[1]} {parts[0]}"
    tokens = [t for t in _fold(name).split() if t not in _PERSON_TITLES]
    return " ".join(tokens) or None


# ── values ──

_DATE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$")


def parse_text(raw: str) -> str | None:
    value = raw.strip()
    return value or None


EARLIEST_YEAR = 1950
LATEST_YEAR = 2100
# The date that decides a record's fiscal year (agreement start, contract
# date, trip/event start) cannot be more than this many years after the
# load: a "2099" start date is a placeholder, not a future grant.
FISCAL_DATE_MAX_YEARS_AHEAD = 2


def parse_date(raw: str) -> date | None:
    value = raw.strip()
    if not value:
        return None
    m = _DATE.match(value)
    if not m:
        raise ParseError(f"not a date: {value!r}")
    year, month, day = (int(g) for g in m.groups())
    # Placeholders publishers use for "unknown" (1900-01-01, 1899-12-30,
    # 9999-12-31, 0001-01-01) and anything else outside a plausible window
    # are NULL, with the text kept in _parse_errors: they must never reach
    # a date range, a fiscal-year bucket or a Coverage period.
    if not EARLIEST_YEAR <= year <= LATEST_YEAR:
        raise ParseError(f"placeholder or implausible date: {value!r}")
    try:
        return date(year, month, day)
    except ValueError as exc:
        raise ParseError(f"not a date: {value!r}") from exc


def parse_money(raw: str) -> Decimal | None:
    """'1,234.50', '$1 234,50', '(12.00)', '1234' -> Decimal."""
    value = raw.strip().replace("\u00a0", " ").replace("$", "").replace(" ", "")
    if not value or value in {"-", "--"}:
        return None
    negative = value.startswith("(") and value.endswith(")")
    if negative:
        value = value[1:-1]
    if "," in value and "." in value:
        value = value.replace(",", "")
    elif "," in value:
        # A lone comma followed by 1-2 digits is a decimal comma
        # (French); otherwise it groups thousands.
        value = value.replace(",", ".") if re.fullmatch(r"-?\d+,\d{1,2}", value) else value.replace(",", "")
    try:
        number = Decimal(value)
    except InvalidOperation as exc:
        raise ParseError(f"not an amount: {raw.strip()!r}") from exc
    if not number.is_finite() or abs(number) >= Decimal("1e15"):
        raise ParseError(f"amount out of range: {raw.strip()!r}")
    # BigQuery NUMERIC holds 9 decimal places; publishers sometimes write
    # float noise ("6115.870000000001").
    exponent = number.as_tuple().exponent
    if isinstance(exponent, int) and exponent < -9:
        number = number.quantize(Decimal("1e-9"))
    return -number if negative else number


def parse_int(raw: str) -> int | None:
    value = raw.strip().replace(",", "")
    if not value:
        return None
    if re.fullmatch(r"-?\d+(\.0+)?", value):
        return int(Decimal(value))
    raise ParseError(f"not a whole number: {raw.strip()!r}")


def fiscal_year(day: date | None) -> str | None:
    """Federal fiscal year (April to March): 2024-05-01 -> '2024-25'."""
    if day is None:
        return None
    start = day.year if day.month >= 4 else day.year - 1
    return f"{start}-{(start + 1) % 100:02d}"
