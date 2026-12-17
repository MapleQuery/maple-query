"""Name keys for the facts.* tables: the same deterministic keys
services/facts-load writes into recipient_key / vendor_key / name_key.

This is a copy of `facts_load.core.normalize.org_key` / `person_key`
(the two services don't share a package). Both copies are pinned to
`services/facts-load/tests/fixtures/name_keys.json` by tests, so a change
to one that isn't made to the other fails CI.
"""

from __future__ import annotations

import re
import unicodedata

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
