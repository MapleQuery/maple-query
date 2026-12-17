import json
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

from facts_load.core.normalize import (
    ParseError,
    fiscal_year,
    org_key,
    parse_date,
    parse_int,
    parse_money,
    person_key,
)

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "name_keys.json"


def test_name_keys_match_fixture() -> None:
    # The agent's copy (semantic_enrich.core.facts_names) is pinned to the
    # same file.
    fixture = json.loads(FIXTURE.read_text())
    for raw, key in fixture["org_key"].items():
        assert org_key(raw) == key, raw
    for raw, key in fixture["person_key"].items():
        assert person_key(raw) == key, raw


def test_mckinsey_spellings_collapse() -> None:
    keys = {
        org_key(s)
        for s in (
            "MCKINSEY & COMPANY CANADA",
            "Mckinsey & Co Canada",
            "McKinsey and Company Canada Inc.",
        )
    }
    assert keys == {"MCKINSEY AND COMPANY CANADA"}


@pytest.mark.parametrize(
    ("raw", "want"),
    [
        ("1234", Decimal("1234")),
        ("1,234.50", Decimal("1234.50")),
        ("$ 1 234,50", Decimal("1234.50")),
        ("(12.00)", Decimal("-12.00")),
        ("-5.1", Decimal("-5.1")),
        ("6115.870000000001", Decimal("6115.870000000")),
        ("", None),
        ("  ", None),
    ],
)
def test_parse_money(raw: str, want: Decimal | None) -> None:
    assert parse_money(raw) == want


@pytest.mark.parametrize("raw", ["abc", "12..3", "1e40"])
def test_parse_money_rejects(raw: str) -> None:
    with pytest.raises(ParseError):
        parse_money(raw)


def test_parse_date() -> None:
    assert parse_date("2024-03-31") == date(2024, 3, 31)
    assert parse_date("2024/3/1") == date(2024, 3, 1)
    assert parse_date("2024-03-31 00:00:00") == date(2024, 3, 31)
    assert parse_date("") is None
    for bad in (
        "31-03-2024",
        "2024-02-30",
        "0202-01-01",
        "9999-12-31",
        "1900-01-01",
        "1899-12-30",
        "0001-01-01",
    ):
        with pytest.raises(ParseError):
            parse_date(bad)


def test_parse_int() -> None:
    assert parse_int("3") == 3
    assert parse_int("3.0") == 3
    assert parse_int("") is None
    with pytest.raises(ParseError):
        parse_int("current")


def test_fiscal_year_starts_in_april() -> None:
    assert fiscal_year(date(2024, 3, 31)) == "2023-24"
    assert fiscal_year(date(2024, 4, 1)) == "2024-25"
    assert fiscal_year(date(1999, 12, 1)) == "1999-00"
    assert fiscal_year(None) is None
