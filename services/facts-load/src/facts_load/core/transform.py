"""CSV rows -> typed JSON rows for one facts table.

A value that does not have its column's type is never dropped and never
guessed: the typed column is NULL and the original text goes into
`_parse_errors` on the same row (quarantine over drop). The row itself
is always kept, so the loaded row count can be reconciled with the
publisher's.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from datetime import date
from typing import Any

from facts_load.core.normalize import (
    FISCAL_DATE_MAX_YEARS_AHEAD,
    ParseError,
    fiscal_year,
    parse_date,
    parse_int,
    parse_money,
    parse_text,
)
from facts_load.core.tables import TableSpec

META_COLUMNS = ("_row_number", "_run_id", "_parse_errors")
DERIVED_COLUMNS = ("fiscal_year", "recipient_key", "vendor_key", "name_key", "is_latest_amendment")


class HeaderMismatchError(ValueError):
    """The publisher's CSV header is not the schema's column list."""


def source_columns(schema: list[dict[str, Any]]) -> list[str]:
    """Publisher columns, in schema (= CSV) order."""
    return [f["name"] for f in schema if f["name"] not in META_COLUMNS and f["name"] not in DERIVED_COLUMNS]


def check_header(header: list[str], schema: list[dict[str, Any]]) -> None:
    expected = source_columns(schema)
    got = [h.strip().lstrip("\ufeff") for h in header]
    if got != expected:
        missing = [c for c in expected if c not in got]
        extra = [c for c in got if c not in expected]
        raise HeaderMismatchError(
            f"header differs from schema: missing={missing} extra={extra} "
            f"(order {'differs' if not missing and not extra else 'n/a'})"
        )


def _parser(bq_type: str) -> Callable[[str], Any]:
    if bq_type == "DATE":

        def as_date(raw: str) -> Any:
            d = parse_date(raw)
            return d.isoformat() if d else None

        return as_date
    if bq_type == "NUMERIC":

        def as_numeric(raw: str) -> Any:
            n = parse_money(raw)
            return str(n) if n is not None else None

        return as_numeric
    if bq_type == "INT64":
        return parse_int
    if bq_type == "STRING":
        return parse_text
    raise ValueError(f"no parser for BigQuery type {bq_type}")


@dataclass
class TransformStats:
    rows: int = 0
    parse_error_rows: int = 0
    bad_width_rows: int = 0


def transform(
    rows: Iterable[list[str]],
    *,
    spec: TableSpec,
    schema: list[dict[str, Any]],
    run_id: str,
    stats: TransformStats,
    today: date | None = None,
) -> Iterator[dict[str, Any]]:
    latest_fiscal = date((today or date.today()).year + FISCAL_DATE_MAX_YEARS_AHEAD, 12, 31)
    columns = source_columns(schema)
    types = {f["name"]: f["type"] for f in schema}
    parsers = [(_parser(types[c]), c) for c in columns]
    width = len(columns)
    for index, raw in enumerate(rows, start=1):
        stats.rows += 1
        errors: list[dict[str, str]] = []
        if len(raw) != width:
            # A row with the wrong number of fields is kept whole as an
            # error so nothing is lost and the count still reconciles.
            stats.bad_width_rows += 1
            errors.append({"column": "_row", "value": ",".join(raw)[:10_000]})
            raw = (raw + [""] * width)[:width]
        out: dict[str, Any] = {}
        for (parse, col), value in zip(parsers, raw, strict=True):
            try:
                out[col] = parse(value)
            except ParseError:
                out[col] = None
                errors.append({"column": col, "value": value.strip()[:1000]})
        fy_source = out.get(spec.fiscal_date_column)
        fy_date = _iso(fy_source)
        if fy_date is not None and fy_date > latest_fiscal:
            out[spec.fiscal_date_column] = None
            errors.append({"column": spec.fiscal_date_column, "value": str(fy_source)})
            fy_source = None
        out["fiscal_year"] = fiscal_year(_iso(fy_source))
        out[spec.key_column] = spec.key_fn(out.get(spec.key_source))
        out["_row_number"] = index
        out["_run_id"] = run_id
        out["_parse_errors"] = errors
        if errors:
            stats.parse_error_rows += 1
        yield out


def _iso(value: Any) -> date | None:
    return date.fromisoformat(value) if isinstance(value, str) else None
