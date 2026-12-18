"""Kinds of federal contract, by economic object code.

The contracts disclosure tags each contract with an `economic_object_code`
from the Government-wide Chart of Accounts (Receiver General). The chart
groups codes into report objects (e.g. 048 Management consulting) and
those into standard objects (e.g. 04 Professional and special services).
So "professional services contracts" is a code set, not a phrase: every
code under standard object 04.

A category is one of:
- a standard object id (`professional_services` = standard object 04, ...);
- a report object id, slugged from its published name
  (`management_consulting` = 048, `informatics_services` = 047, ...);
- a 4-digit economic object code (`0473` IT and telecommunications
  consultants).

The code table is generated (`scripts/build_object_codes.py`) from the
published chart, so the mapping is the government's, not ours.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from semantic_enrich.core.object_codes_data import CODES, REPORT_OBJECTS

SOURCE_TITLE = "Object codes list as per the Government-wide Chart of Accounts"
SOURCE_URL = "https://open.canada.ca/data/en/dataset/24969dcc-6618-4aa0-94d9-083e6400072a"

# Standard objects that contracts can fall under (goods and services);
# personnel, transfer payments and accounting objects are not contracts.
STANDARD_OBJECTS: dict[str, tuple[str, str]] = {
    "transportation_communications": ("02", "Transportation and communications"),
    "information": ("03", "Information"),
    "professional_services": ("04", "Professional and special services"),
    "rentals": ("05", "Rentals"),
    "repair_maintenance": ("06", "Repair and maintenance"),
    "utilities_materials_supplies": ("07", "Utilities, materials and supplies"),
    "land_buildings_works": ("08", "Acquisition of land, buildings and works"),
    "machinery_equipment": ("09", "Acquisition of machinery and equipment"),
}
_CONTRACT_SOS = {so for so, _ in STANDARD_OBJECTS.values()}

# SQL: the column as a 4-digit code, or NULL when it is not one. The
# source mixes '473' and '0473' for one code, and has 'N/A', '#', blanks.
NORMALISED_CODE_SQL = (
    "IF(REGEXP_CONTAINS(TRIM(economic_object_code), r'^[0-9]{3,4}$'), "
    "LPAD(TRIM(economic_object_code), 4, '0'), NULL)"
)


def _slug(name: str) -> str:
    s = name.lower().replace("&", "and")
    s = re.sub(r"[^a-z0-9]+", "_", s).strip("_")
    return s


def _report_categories() -> dict[str, str]:
    out: dict[str, str] = {}
    for code, (name, so) in sorted(REPORT_OBJECTS.items()):
        if so not in _CONTRACT_SOS or "reallocation" in name.lower():
            continue
        slug = _slug(name)
        if slug in out or slug in STANDARD_OBJECTS:
            raise RuntimeError(f"duplicate category id {slug!r}")
        out[slug] = code
    return out


REPORT_CATEGORIES: dict[str, str] = _report_categories()


class CategoryError(ValueError):
    """A category the model can fix; the message lists the valid ones."""


@dataclass(frozen=True)
class Category:
    id: str
    label: str
    level: str  # standard_object | report_object | economic_object
    codes: tuple[str, ...]

    def describe(self) -> str:
        if self.level == "standard_object":
            return f"standard object {STANDARD_OBJECTS[self.id][0]} {self.label} ({len(self.codes)} codes)"
        if self.level == "report_object":
            return f"report object {REPORT_CATEGORIES[self.id]} {self.label} ({len(self.codes)} codes)"
        return f"code {self.id} {self.label}"


def normalise_code(raw: str) -> str | None:
    s = str(raw).strip()
    return s.zfill(4) if re.fullmatch(r"\d{3,4}", s) else None


def code_name(code: str) -> str:
    hit = CODES.get(code)
    return hit[0] if hit else ""


def resolve(value: str) -> Category:
    v = str(value).strip()
    key = _slug(v)
    if key in STANDARD_OBJECTS:
        so, label = STANDARD_OBJECTS[key]
        codes = tuple(sorted(c for c, (_, _, s) in CODES.items() if s == so))
        return Category(key, label, "standard_object", codes)
    if key in REPORT_CATEGORIES:
        ro = REPORT_CATEGORIES[key]
        codes = tuple(sorted(c for c, (_, r, _) in CODES.items() if r == ro))
        return Category(key, REPORT_OBJECTS[ro][0], "report_object", codes)
    if re.fullmatch(r"\d{4}", v):
        if v not in CODES:
            raise CategoryError(f"{v} is not an economic object code in the Chart of Accounts")
        return Category(v, CODES[v][0], "economic_object", (v,))
    raise CategoryError(
        f"unknown category {value!r}. Use a standard object ({', '.join(STANDARD_OBJECTS)}), a report "
        f"object ({', '.join(REPORT_CATEGORIES)}), or a 4-digit economic object code such as 0473"
    )


def catalogue() -> str:
    """One line per category id, for the tool description and errors."""
    lines = [f"{k} (standard object {so})" for k, (so, _) in STANDARD_OBJECTS.items()]
    lines += [f"{k} ({REPORT_CATEGORIES[k]})" for k in REPORT_CATEGORIES]
    return ", ".join(lines)
