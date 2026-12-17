import json
from datetime import date
from pathlib import Path

import pytest

from facts_load.core.tables import TABLES
from facts_load.core.transform import (
    HeaderMismatchError,
    TransformStats,
    check_header,
    source_columns,
    transform,
)

SCHEMAS = Path(__file__).resolve().parents[4] / "infra" / "terraform" / "schemas"


def schema(name: str) -> list[dict]:
    return json.loads((SCHEMAS / f"facts_{name}.json").read_text())


def test_every_spec_matches_its_schema() -> None:
    for spec in TABLES.values():
        cols = {f["name"]: f["type"] for f in schema(spec.name)}
        assert cols[spec.fiscal_date_column] == "DATE"
        assert spec.key_column in cols and spec.key_source in cols
        assert ("is_latest_amendment" in cols) == (spec.latest_partition is not None)
        for meta in ("_row_number", "_run_id", "_parse_errors", "fiscal_year"):
            assert meta in cols
        for col in spec.cluster:
            assert col in cols


def test_header_must_match() -> None:
    s = schema("travel")
    check_header(["\ufeff" + source_columns(s)[0], *source_columns(s)[1:]], s)
    with pytest.raises(HeaderMismatchError):
        check_header(source_columns(s)[:-1], s)


def travel_row(**over: str) -> list[str]:
    cols = source_columns(schema("travel"))
    row = dict.fromkeys(cols, "")
    row.update(
        name="Carney, Right Honourable Mark",
        start_date="2025-04-02",
        total="1,118.46",
        owner_org="pco-bcp",
    )
    row.update(over)
    return [row[c] for c in cols]


def test_transform_types_and_derives() -> None:
    stats = TransformStats()
    out = list(
        transform([travel_row()], spec=TABLES["travel"], schema=schema("travel"), run_id="r1", stats=stats)
    )
    assert out[0]["total"] == "1118.46"
    assert out[0]["start_date"] == "2025-04-02"
    assert out[0]["fiscal_year"] == "2025-26"
    assert out[0]["name_key"] == "MARK CARNEY"
    assert out[0]["_row_number"] == 1 and out[0]["_run_id"] == "r1"
    assert out[0]["_parse_errors"] == []
    assert stats.rows == 1 and stats.parse_error_rows == 0


def test_bad_values_are_kept_not_dropped() -> None:
    stats = TransformStats()
    rows = [travel_row(total="n/a", start_date="soon"), travel_row()[:-2]]
    out = list(transform(rows, spec=TABLES["travel"], schema=schema("travel"), run_id="r", stats=stats))
    assert len(out) == 2  # both rows survive, so counts still reconcile
    assert out[0]["total"] is None
    assert {e["column"] for e in out[0]["_parse_errors"]} == {"total", "start_date"}
    assert out[1]["_parse_errors"][0]["column"] == "_row"
    assert stats.parse_error_rows == 2 and stats.bad_width_rows == 1


@pytest.mark.parametrize("placeholder", ["1900-01-01", "9999-12-31", "2099-04-01", "not a date"])
def test_placeholder_dates_are_null_with_raw_kept_and_no_fiscal_year(placeholder: str) -> None:
    """A placeholder must never reach a date range or a fiscal-year bucket
    (the 1900-01-01 start date that produced fiscal year '1899-00')."""
    stats = TransformStats()
    (out,) = transform(
        [travel_row(start_date=placeholder)],
        spec=TABLES["travel"],
        schema=schema("travel"),
        run_id="r1",
        stats=stats,
        today=date(2026, 12, 16),
    )
    assert out["start_date"] is None
    assert out["fiscal_year"] is None
    assert {"column": "start_date", "value": placeholder} in out["_parse_errors"]
    assert stats.rows == 1 and stats.parse_error_rows == 1  # kept, counted, reconciles


def test_near_future_fiscal_dates_are_kept() -> None:
    (out,) = transform(
        [travel_row(start_date="2027-05-01")],
        spec=TABLES["travel"],
        schema=schema("travel"),
        run_id="r1",
        stats=TransformStats(),
        today=date(2026, 12, 16),
    )
    assert out["fiscal_year"] == "2027-28" and out["_parse_errors"] == []
