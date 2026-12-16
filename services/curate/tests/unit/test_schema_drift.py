"""The dataclasses and infra/terraform/schemas/curated_*.json describe the
same tables; a field added on one side only fails here."""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path

import pytest

from curate.core.merge import (
    OFFICE_TERMS,
    PEOPLE,
    PERSON_CONTRIBUTIONS,
    PERSON_EXPENSES,
    PERSON_NAMES,
    PERSON_TERMS,
    POLITICIAN_NAMES,
    POLITICIAN_RECORDS,
    POLITICIANS,
    SOURCE_COVERAGE,
    TableSpec,
)
from curate.types import (
    OfficeTerm,
    Person,
    PersonContribution,
    PersonExpense,
    PersonName,
    PersonTerm,
    Politician,
    PoliticianName,
    PoliticianRecord,
    SourceCoverage,
)

SCHEMAS = Path(__file__).resolve().parents[4] / "infra" / "terraform" / "schemas"
BOOKKEEPING = {"run_id", "updated_at"}


@pytest.mark.parametrize(
    ("spec", "cls"),
    [
        (PEOPLE, Person),
        (PERSON_NAMES, PersonName),
        (PERSON_TERMS, PersonTerm),
        (PERSON_CONTRIBUTIONS, PersonContribution),
        (PERSON_EXPENSES, PersonExpense),
        (POLITICIANS, Politician),
        (POLITICIAN_NAMES, PoliticianName),
        (OFFICE_TERMS, OfficeTerm),
        (POLITICIAN_RECORDS, PoliticianRecord),
        (SOURCE_COVERAGE, SourceCoverage),
    ],
)
def test_dataclass_matches_schema(spec: TableSpec, cls: type) -> None:
    schema = json.loads((SCHEMAS / spec.schema_file).read_text())
    schema_cols = [f["name"] for f in schema if f["name"] not in BOOKKEEPING]
    assert schema_cols == [f.name for f in dataclasses.fields(cls)]
    assert set(spec.key) <= set(schema_cols)
