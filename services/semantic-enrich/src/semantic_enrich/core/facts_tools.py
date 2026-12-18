"""`query_federal_spending`: exact answers over the facts.* tables.

services/facts-load mirrors four federal proactive-disclosure tables
(grants and contributions, contracts over $10K, travel, hospitality)
into typed BigQuery tables every night, and only swaps a snapshot in
when its row count equals the publisher's. So a total computed here is
a total over every published row, not over the first 1,000 rows the
live DataStore hands back: the result's Coverage says `complete=True`
and names the snapshot's as-of date.

The model never writes SQL. It names a table and structured filters;
this module compiles them to a parameter-bound query over allow-listed
columns. Name matching uses the same deterministic keys facts-load
writes (facts_names.org_key / person_key), token by token, and the
result lists every spelling that matched, so "McKinsey" totals all
eight published spellings and says which ones.
"""

from __future__ import annotations

import dataclasses
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

from google.cloud import bigquery

from semantic_enrich.core.coverage import Coverage, attach
from semantic_enrich.core.facts_names import org_key, person_key
from semantic_enrich.core.object_codes import (
    NORMALISED_CODE_SQL,
    Category,
    CategoryError,
    code_name,
    normalise_code,
)
from semantic_enrich.core.object_codes import (
    SOURCE_TITLE as OBJECT_CODES_TITLE,
)
from semantic_enrich.core.object_codes import (
    SOURCE_URL as OBJECT_CODES_URL,
)
from semantic_enrich.core.object_codes import (
    resolve as resolve_category,
)
from semantic_enrich.core.object_codes_data import CODES as OBJECT_CODES
from semantic_enrich.core.tool_registry import ToolSpec

DATASET = "facts"
MAX_BYTES_BILLED = 5 * 1024**3
QUERY_TIMEOUT_MS = 45_000
MAX_GROUPS = 100
MAX_ROWS = 50
MANIFEST_TTL_S = 600.0


@dataclass(frozen=True)
class FactsTable:
    name: str
    title: str
    resource_id: str
    package_id: str
    date_column: str
    key_column: str
    name_column: str
    key_kind: str  # "org" | "person"
    value_column: str
    extra_sums: tuple[str, ...]
    amendments: bool
    text_columns: tuple[str, ...]
    filter_columns: tuple[str, ...]
    group_columns: tuple[str, ...]
    row_columns: tuple[str, ...]
    id_column: str
    measure_note: str

    @property
    def url(self) -> str:
        return f"https://open.canada.ca/data/en/dataset/{self.package_id}/resource/{self.resource_id}"


TABLES: dict[str, FactsTable] = {
    t.name: t
    for t in (
        FactsTable(
            name="grants",
            title="Proactive Disclosure - Grants and Contributions",
            resource_id="1d15a62f-5656-49ad-8c88-f40ce689d831",
            package_id="432527ab-7aac-45b5-81d6-7597107a7013",
            date_column="agreement_start_date",
            key_column="recipient_key",
            name_column="recipient_legal_name",
            key_kind="org",
            value_column="agreement_value",
            extra_sums=(),
            amendments=True,
            text_columns=(
                "agreement_title_en",
                "prog_name_en",
                "description_en",
                "recipient_operating_name",
                "recipient_legal_name",
            ),
            filter_columns=(
                "recipient_country",
                "recipient_province",
                "recipient_city",
                "recipient_type",
                "agreement_type",
                "federal_riding_number",
                "federal_riding_name_en",
                "recipient_business_number",
                "prog_name_en",
                "naics_identifier",
            ),
            group_columns=(
                "recipient_country",
                "recipient_province",
                "recipient_type",
                "agreement_type",
                "prog_name_en",
                "federal_riding_name_en",
                "recipient_city",
            ),
            row_columns=(
                "recipient_legal_name",
                "recipient_operating_name",
                "agreement_title_en",
                "prog_name_en",
                "agreement_value",
                "agreement_start_date",
                "agreement_end_date",
                "recipient_city",
                "recipient_province",
                "recipient_country",
                "federal_riding_name_en",
                "ref_number",
                "amendment_number",
            ),
            id_column="ref_number",
            measure_note=(
                "agreement values committed (latest amendment of each agreement): the amount an "
                "agreement commits over its life, not amounts paid out so far"
            ),
        ),
        FactsTable(
            name="contracts",
            title="Proactive Publication - Contracts over $10,000",
            resource_id="fac950c0-00d5-4ec1-a4d3-9cbebf98a305",
            package_id="d8f85d91-7dec-4fd1-8055-483b77225d8b",
            date_column="contract_date",
            key_column="vendor_key",
            name_column="vendor_name",
            key_kind="org",
            value_column="contract_value",
            extra_sums=(),
            amendments=True,
            text_columns=("description_en", "comments_en", "vendor_name"),
            filter_columns=(
                "solicitation_procedure",
                "instrument_type",
                "commodity_type",
                "country_of_vendor",
                "economic_object_code",
                "reporting_period",
                "procurement_id",
                "indigenous_business",
            ),
            group_columns=(
                "solicitation_procedure",
                "commodity_type",
                "country_of_vendor",
                "instrument_type",
                "description_en",
                "economic_object",
            ),
            row_columns=(
                "vendor_name",
                "description_en",
                "contract_value",
                "original_value",
                "amendment_value",
                "contract_date",
                "contract_period_start",
                "delivery_date",
                "solicitation_procedure",
                "procurement_id",
                "reference_number",
                "reporting_period",
                "economic_object_code",
            ),
            id_column="reference_number",
            measure_note=(
                "contract values awarded incl. amendments (latest report of each contract), not payments; "
                "contracts of $10,000 or less are not disclosed"
            ),
        ),
        FactsTable(
            name="travel",
            title="Proactive Disclosure - Travel Expenses",
            resource_id="8282db2a-878f-475c-af10-ad56aa8fa72c",
            package_id="009f9a49-c2d9-4d29-a6d4-1a228da335ce",
            date_column="start_date",
            key_column="name_key",
            name_column="name",
            key_kind="person",
            value_column="total",
            extra_sums=("airfare", "other_transport", "lodging", "meals", "other_expenses"),
            amendments=False,
            text_columns=(
                "purpose_en",
                "destination_en",
                "destination_2_en",
                "destination_other_en",
                "title_en",
            ),
            filter_columns=("title_en", "disclosure_group", "ref_number"),
            group_columns=("title_en", "destination_en", "disclosure_group", "name"),
            row_columns=(
                "name",
                "title_en",
                "purpose_en",
                "destination_en",
                "start_date",
                "end_date",
                "airfare",
                "other_transport",
                "lodging",
                "meals",
                "other_expenses",
                "total",
                "ref_number",
            ),
            id_column="ref_number",
            measure_note=(
                "travel claims proactively disclosed by federal officials (ministers, exempt staff, "
                "senior officials); not all public servants, and not MPs or senators (Parliament "
                "reports those separately); trips are disclosed ~30 days after the quarter they end in"
            ),
        ),
        FactsTable(
            name="hospitality",
            title="Proactive Disclosure - Hospitality Expenses",
            resource_id="7b301f1a-2a7a-48bd-9ea9-e0ac4a5313ed",
            package_id="b9f51ef4-4605-4ef2-8231-62a2edda1b54",
            date_column="start_date",
            key_column="name_key",
            name_column="name",
            key_kind="person",
            value_column="total",
            extra_sums=("employee_attendees", "guest_attendees"),
            amendments=False,
            text_columns=("description_en", "location_en", "vendor_en", "title_en"),
            filter_columns=("title_en", "disclosure_group", "ref_number"),
            group_columns=("title_en", "location_en", "vendor_en", "disclosure_group", "name"),
            row_columns=(
                "name",
                "title_en",
                "description_en",
                "location_en",
                "vendor_en",
                "start_date",
                "employee_attendees",
                "guest_attendees",
                "total",
                "ref_number",
            ),
            id_column="ref_number",
            measure_note=(
                "hospitality events proactively disclosed by federal officials (ministers, exempt staff, "
                "senior officials); not all public servants, and not MPs or senators"
            ),
        ),
    )
}

GROUPS_COMMON = ("fiscal_year", "year", "month", "department", "name")
INTERNATIONAL_ORGS = ("dfatd-maecd",)
_FY = re.compile(r"^(\d{4})(?:-(\d{2}|\d{4}))?$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO2 = re.compile(r"^[A-Z]{2}$")


class FactsArgsError(ValueError):
    """An argument the model can fix."""


# ── query model ──


@dataclass
class Query:
    table: FactsTable
    name: str | None = None
    name_keys: list[str] = field(default_factory=list)
    department: str | None = None
    text: list[str] = field(default_factory=list)
    filters: dict[str, list[str]] = field(default_factory=dict)
    categories: list[Category] = field(default_factory=list)
    program: list[str] = field(default_factory=list)
    fiscal_year_from: str | None = None
    fiscal_year_to: str | None = None
    date_from: str | None = None
    date_to: str | None = None
    min_value: float | None = None
    country_code: str | None = None
    country_name: str | None = None
    group_by: list[str] = field(default_factory=list)
    mode: str = "summary"  # summary | rows
    sort: str = "value"  # value | count | group | date
    limit: int = 25
    all_amendments: bool = False


def _fy(value: Any, arg: str) -> str:
    """'2023-24', '2023-2024', '2023' -> '2023-24' (fiscal year starting April 2023)."""
    m = _FY.match(str(value).strip())
    if not m:
        raise FactsArgsError(f"{arg} must be a federal fiscal year like '2023-24', got {value!r}")
    start = int(m.group(1))
    return f"{start}-{(start + 1) % 100:02d}"


def parse_args(args: dict[str, Any]) -> Query:
    table = TABLES.get(str(args.get("table") or "").strip().lower())
    if table is None:
        raise FactsArgsError(f"table must be one of {sorted(TABLES)}")
    q = Query(table=table)
    if args.get("name"):
        q.name = str(args["name"]).strip()
    if args.get("name_keys"):
        if not isinstance(args["name_keys"], list):
            raise FactsArgsError("name_keys must be a list of keys from a previous name_matches")
        q.name_keys = [str(k).strip().upper() for k in args["name_keys"] if str(k).strip()][:50]
    if args.get("department"):
        q.department = str(args["department"]).strip()
    text = args.get("text")
    if text:
        words = text if isinstance(text, list) else re.findall(r"\S+", str(text))
        q.text = [str(w).strip().lower() for w in words if str(w).strip()][:8]
    filters = args.get("filters") or {}
    if not isinstance(filters, dict):
        raise FactsArgsError("filters must be an object of column -> value or list of values")
    for col, val in filters.items():
        if col not in table.filter_columns:
            raise FactsArgsError(
                f"filter column {col!r} is not filterable on {table.name}; use one of "
                f"{list(table.filter_columns)}, or `text`, `name`, `department`"
            )
        vals = val if isinstance(val, list) else [val]
        clean = [str(v).strip() for v in vals if str(v).strip()][:50]
        if col == "economic_object_code":
            # The source writes one code as '473' or '0473'.
            clean = [normalise_code(v) or v for v in clean]
        q.filters[col] = clean
    category = args.get("category")
    if category:
        if table.name != "contracts":
            raise FactsArgsError(
                "category works on the contracts table only (economic object codes); for grants use "
                "`program` (words of the program name)"
            )
        values = category if isinstance(category, list) else [category]
        try:
            q.categories = [resolve_category(str(v)) for v in values if str(v).strip()][:6]
        except CategoryError as exc:
            raise FactsArgsError(str(exc)) from exc
    program = args.get("program")
    if program:
        if table.name != "grants":
            raise FactsArgsError("program works on the grants table only; for contracts use `category`")
        words = program if isinstance(program, list) else re.findall(r"\S+", str(program))
        q.program = [str(w).strip().lower() for w in words if str(w).strip()][:8]
    if args.get("fiscal_year"):
        q.fiscal_year_from = q.fiscal_year_to = _fy(args["fiscal_year"], "fiscal_year")
    if args.get("fiscal_year_from"):
        q.fiscal_year_from = _fy(args["fiscal_year_from"], "fiscal_year_from")
    if args.get("fiscal_year_to"):
        q.fiscal_year_to = _fy(args["fiscal_year_to"], "fiscal_year_to")
    for key in ("date_from", "date_to"):
        if args.get(key):
            val = str(args[key]).strip()
            if not _DATE.match(val):
                raise FactsArgsError(f"{key} must be YYYY-MM-DD")
            setattr(q, key, val)
    if args.get("min_value") is not None:
        try:
            q.min_value = float(args["min_value"])
        except (TypeError, ValueError) as exc:
            raise FactsArgsError("min_value must be a number") from exc
    country = args.get("country")
    if country:
        if table.name != "grants":
            raise FactsArgsError("country works on the grants table only")
        if not isinstance(country, dict):
            raise FactsArgsError('country must be {"code": "UA", "name": "Ukraine"}')
        code = str(country.get("code") or "").strip().upper()
        cname = str(country.get("name") or "").strip()
        if not _ISO2.match(code) or not cname:
            raise FactsArgsError(
                "country needs an ISO 3166 two-letter code and English name, "
                'e.g. {"code": "UA", "name": "Ukraine"}'
            )
        q.country_code, q.country_name = code, cname
    group_by = args.get("group_by") or []
    if isinstance(group_by, str):
        group_by = [group_by]
    allowed = GROUPS_COMMON + table.group_columns
    for g in group_by[:2]:
        if g == "economic_object_code" and table.name == "contracts":
            g = "economic_object"
        if g not in allowed:
            raise FactsArgsError(f"group_by {g!r} not available on {table.name}; use {list(allowed)}")
        q.group_by.append(g)
    mode = str(args.get("mode") or "summary")
    if mode not in ("summary", "rows"):
        raise FactsArgsError("mode is 'summary' (totals, optional group_by) or 'rows' (individual records)")
    q.mode = mode
    sort = str(args.get("sort") or "value")
    if sort not in ("value", "count", "group", "date"):
        raise FactsArgsError("sort is one of value, count, group, date")
    q.sort = sort
    limit = args.get("limit", 25)
    try:
        q.limit = max(1, min(int(limit), MAX_GROUPS if mode == "summary" else MAX_ROWS))
    except (TypeError, ValueError) as exc:
        raise FactsArgsError("limit must be an integer") from exc
    q.all_amendments = bool(args.get("include_all_amendments"))
    return q


# ── SQL ──


def _key(table: FactsTable, raw: str) -> str | None:
    return person_key(raw) if table.key_kind == "person" else org_key(raw)


def _where(q: Query) -> tuple[str, list[Any]]:
    t = q.table
    conds: list[str] = []
    params: list[Any] = []
    if t.amendments and not q.all_amendments:
        conds.append("is_latest_amendment")
    if q.name:
        key = _key(t, q.name)
        tokens = (key or "").split()
        if not tokens:
            raise FactsArgsError("name has no searchable words")
        for i, tok in enumerate(tokens[:6]):
            conds.append(f"REGEXP_CONTAINS({t.key_column}, @name_re_{i})")
            params.append(
                bigquery.ScalarQueryParameter(f"name_re_{i}", "STRING", rf"(^| ){re.escape(tok)}( |$)")
            )
    if q.name_keys:
        conds.append(f"{t.key_column} IN UNNEST(@name_keys)")
        params.append(bigquery.ArrayQueryParameter("name_keys", "STRING", q.name_keys))
    if q.department:
        conds.append("(LOWER(owner_org) = @dept OR STRPOS(LOWER(owner_org_title), @dept) > 0)")
        params.append(bigquery.ScalarQueryParameter("dept", "STRING", q.department.lower()))
    for i, word in enumerate(q.text):
        ors = " OR ".join(f"STRPOS(LOWER({c}), @text_{i}) > 0" for c in t.text_columns)
        conds.append(f"({ors})")
        params.append(bigquery.ScalarQueryParameter(f"text_{i}", "STRING", word))
    for j, (col, vals) in enumerate(q.filters.items()):
        expr = NORMALISED_CODE_SQL if col == "economic_object_code" else f"UPPER(TRIM({col}))"
        conds.append(f"{expr} IN UNNEST(@f_{j})")
        params.append(bigquery.ArrayQueryParameter(f"f_{j}", "STRING", [v.upper() for v in vals]))
    if q.categories:
        codes = sorted({c for cat in q.categories for c in cat.codes})
        conds.append(f"{NORMALISED_CODE_SQL} IN UNNEST(@cat_codes)")
        params.append(bigquery.ArrayQueryParameter("cat_codes", "STRING", codes))
    if q.program:
        words = []
        for i, word in enumerate(q.program):
            words.append(f"STRPOS(LOWER(prog_name_en), @prog_{i}) > 0")
            params.append(bigquery.ScalarQueryParameter(f"prog_{i}", "STRING", word))
        cond = " AND ".join(words)
        initials = program_initials(q.program)
        if initials:
            # Departments often publish a program under its initials
            # ("SIF Stream 2 - Growth" for the Strategic Innovation Fund).
            cond = f"({cond}) OR REGEXP_CONTAINS(UPPER(prog_name_en), @prog_initials)"
            params.append(
                bigquery.ScalarQueryParameter("prog_initials", "STRING", rf"(^|[^A-Z]){initials}([^A-Z]|$)")
            )
        conds.append(f"({cond})")
    if q.fiscal_year_from:
        conds.append("fiscal_year >= @fy_from")
        params.append(bigquery.ScalarQueryParameter("fy_from", "STRING", q.fiscal_year_from))
    if q.fiscal_year_to:
        conds.append("fiscal_year <= @fy_to")
        params.append(bigquery.ScalarQueryParameter("fy_to", "STRING", q.fiscal_year_to))
    if q.date_from:
        conds.append(f"{t.date_column} >= @d_from")
        params.append(bigquery.ScalarQueryParameter("d_from", "DATE", q.date_from))
    if q.date_to:
        conds.append(f"{t.date_column} <= @d_to")
        params.append(bigquery.ScalarQueryParameter("d_to", "DATE", q.date_to))
    if q.min_value is not None:
        conds.append(f"{t.value_column} >= @min_value")
        params.append(bigquery.ScalarQueryParameter("min_value", "NUMERIC", Decimal(str(q.min_value))))
    if q.country_code:
        conds.append("match_basis IS NOT NULL")
        params.append(bigquery.ScalarQueryParameter("cc", "STRING", q.country_code))
        params.append(
            bigquery.ScalarQueryParameter("cname", "STRING", q.country_name.lower() if q.country_name else "")
        )
        params.append(bigquery.ArrayQueryParameter("intl_orgs", "STRING", list(INTERNATIONAL_ORGS)))
    return (" AND ".join(conds) or "TRUE"), params


_MINOR_WORDS = {"of", "and", "the", "for", "de", "du", "des", "la", "le", "et", "in", "on", "to", "&"}


def program_initials(words: list[str]) -> str | None:
    """'strategic innovation fund' -> 'SIF'. Only for names of 3+ significant
    words, so short, collision-prone initials are never tried."""
    sig = [w for w in words if w not in _MINOR_WORDS and w[:1].isalpha()]
    if len(sig) < 3 or len(sig) > 6:
        return None
    return "".join(w[0] for w in sig).upper()


def _base_cte(q: Query, project: str) -> tuple[str, list[Any]]:
    t = q.table
    where, params = _where(q)
    extra = ""
    if q.country_code:
        extra = (
            ", CASE WHEN UPPER(recipient_country) = @cc THEN 'recipient_in_country' "
            "WHEN STRPOS(LOWER(agreement_title_en), @cname) > 0 AND "
            "(IFNULL(UPPER(recipient_country), '') NOT IN ('CA', '') OR owner_org IN UNNEST(@intl_orgs)) "
            "THEN 'project_named_for_country' "
            "WHEN STRPOS(LOWER(agreement_title_en), @cname) > 0 THEN 'domestic_mention' END AS match_basis"
        )
    source = f"`{project}.{DATASET}.{t.name}`"
    inner = f"SELECT *{extra} FROM {source}"
    return f"WITH base AS (SELECT * FROM ({inner}) WHERE {where})", params


def _group_expr(q: Query, g: str) -> str:
    t = q.table
    if g == "year":
        return f"CAST(EXTRACT(YEAR FROM {t.date_column}) AS STRING)"
    if g == "month":
        return f"FORMAT_DATE('%Y-%m', {t.date_column})"
    if g == "department":
        return "owner_org"
    if g == "name":
        return t.key_column
    if g == "economic_object":
        return NORMALISED_CODE_SQL
    return g


def _time_series(q: Query) -> bool:
    return (
        bool(q.group_by)
        and all(g in ("fiscal_year", "year", "month") for g in q.group_by)
        and q.sort in ("value", "group", "date")
    )


def _sums(t: FactsTable) -> str:
    parts = [f"SUM({t.value_column}) AS value"]
    parts += [f"SUM({c}) AS sum_{c}" for c in t.extra_sums]
    return ", ".join(parts)


def build_sql(q: Query, project: str, *, with_sample: bool = False) -> dict[str, tuple[str, list[Any]]]:
    """Named SQL statements for one call: totals always; groups, rows,
    name matches and the country breakdown when asked for."""
    t = q.table
    cte, params = _base_cte(q, project)
    out: dict[str, tuple[str, list[Any]]] = {}
    main = "base WHERE match_basis != 'domestic_mention'" if q.country_code else "base"
    out["totals"] = (
        f"{cte} SELECT COUNT(*) AS count, {_sums(t)}, MIN(fiscal_year) AS fy_min, "
        f"MAX(fiscal_year) AS fy_max, MIN({t.date_column}) AS date_min, MAX({t.date_column}) AS date_max, "
        f"COUNTIF({t.date_column} IS NULL) AS unknown_date, "
        f"COUNT(DISTINCT {t.key_column}) AS distinct_names FROM {main}",
        params,
    )
    if q.group_by and q.mode == "summary":
        exprs = [f"{_group_expr(q, g)} AS {g}" for g in q.group_by]
        labels = []
        if "department" in q.group_by:
            labels.append("ANY_VALUE(SPLIT(owner_org_title, ' | ')[SAFE_OFFSET(0)]) AS department_name")
        if "name" in q.group_by:
            labels.append(f"ARRAY_AGG(DISTINCT {t.name_column} IGNORE NULLS LIMIT 4) AS spellings")
        order = {
            "value": "value DESC NULLS LAST",
            "count": "count DESC",
            "group": ", ".join(f"{g} ASC" for g in q.group_by),
            "date": ", ".join(f"{g} ASC" for g in q.group_by),
        }[q.sort]
        if _time_series(q):
            # Newest first in SQL so a cut keeps recent periods; run()
            # puts them back in time order.
            order = ", ".join(f"{g} DESC" for g in q.group_by)
        cols = ", ".join([*exprs, *labels, "COUNT(*) AS count", _sums(t)])
        group_list = ", ".join(q.group_by)
        out["groups"] = (
            f"{cte} SELECT {cols} FROM {main} GROUP BY {group_list} ORDER BY {order} LIMIT {MAX_GROUPS + 1}",
            params,
        )
    if q.mode == "rows" or with_sample:
        if q.mode == "rows":
            row_cols = [
                *t.row_columns,
                "fiscal_year",
                "SPLIT(owner_org_title, ' | ')[SAFE_OFFSET(0)] AS department_name",
                "owner_org",
                *(["match_basis"] if q.country_code else []),
            ]
        else:
            # The sample only feeds spot_checks (record id, value, owner):
            # reading the long text columns for it cost most of a call's bytes.
            row_cols = [t.id_column, t.value_column, t.date_column, "owner_org"]
        cols = ", ".join(row_cols)
        order = {
            "value": f"{t.value_column} DESC NULLS LAST",
            "count": f"{t.value_column} DESC NULLS LAST",
            "group": f"{t.date_column} DESC NULLS LAST",
            "date": f"{t.date_column} DESC NULLS LAST",
        }[q.sort]
        limit = q.limit if q.mode == "rows" else 3
        out["rows"] = (f"{cte} SELECT {cols} FROM {main} ORDER BY {order} LIMIT {limit}", params)
    if q.name or q.name_keys:
        out["names"] = (
            f"{cte} SELECT {t.key_column} AS key, ARRAY_AGG(DISTINCT {t.name_column} IGNORE NULLS LIMIT 5) "
            f"AS spellings, COUNT(*) AS count, SUM({t.value_column}) AS value FROM {main} "
            f"GROUP BY key ORDER BY value DESC NULLS LAST LIMIT 15",
            params,
        )
    if q.categories:
        out["category_codes"] = (
            f"{cte} SELECT {NORMALISED_CODE_SQL} AS code, COUNT(*) AS count, SUM({t.value_column}) AS value "
            f"FROM {main} GROUP BY code ORDER BY value DESC NULLS LAST LIMIT 12",
            params,
        )
        # The same scope without the category: records whose code is
        # blank, malformed or not in the chart cannot be classified, so
        # the result says how many were left out.
        open_q = dataclasses.replace(q, categories=[])
        open_cte, open_params = _base_cte(open_q, project)
        out["uncoded"] = (
            f"{open_cte} SELECT COUNT(*) AS count, SUM({t.value_column}) AS value FROM base "
            f"WHERE {NORMALISED_CODE_SQL} IS NULL OR {NORMALISED_CODE_SQL} NOT IN UNNEST(@known_codes)",
            [*open_params, bigquery.ArrayQueryParameter("known_codes", "STRING", sorted(OBJECT_CODES))],
        )
    if q.program:
        out["programs"] = (
            f"{cte} SELECT prog_name_en AS program, COUNT(*) AS count, SUM({t.value_column}) AS value "
            f"FROM {main} GROUP BY program ORDER BY value DESC NULLS LAST LIMIT 12",
            params,
        )
    if q.country_code:
        out["country"] = (
            f"{cte} SELECT match_basis, COUNT(*) AS count, SUM({t.value_column}) AS value "
            "FROM base GROUP BY match_basis",
            params,
        )
    return out


# ── snapshot metadata (as-of, completeness) ──


@dataclass(frozen=True)
class Snapshot:
    table: str
    live: bool
    as_of: str
    loaded_rows: int | None
    publisher_rows: int | None
    period_min: str | None
    period_max: str | None
    checked_at: str
    latest_problem: str | None


_SNAPSHOTS: dict[str, tuple[float, Snapshot]] = {}
_SNAP_LOCK = threading.Lock()


def snapshot(bq: Any, project: str, table: str) -> Snapshot:
    now = time.monotonic()
    with _SNAP_LOCK:
        hit = _SNAPSHOTS.get(table)
        if hit and now - hit[0] < MANIFEST_TTL_S:
            return hit[1]
    sql = (
        f"SELECT status, reason, source_last_modified, loaded_rows, publisher_rows_before, "
        f"publisher_rows_after, period_min, period_max, finished_at "
        f"FROM `{project}.{DATASET}.load_manifest` WHERE table_name = @t "
        "ORDER BY finished_at DESC LIMIT 20"
    )
    res = bq.run_bounded_query(
        sql,
        params=[bigquery.ScalarQueryParameter("t", "STRING", table)],
        timeout_ms=QUERY_TIMEOUT_MS,
        max_bytes_billed=MAX_BYTES_BILLED,
        row_limit=20,
    )
    if res.error or res.timed_out:
        raise FactsSourceError(res.error or "manifest read timed out")
    rows = res.rows
    live = next((r for r in rows if r["status"] == "live"), None)
    # "unchanged" = the publisher's file was re-checked and is identical
    # to the live snapshot, so the live data is current as of that check.
    checked = next((r for r in rows if r["status"] in ("live", "unchanged")), None)
    latest = rows[0] if rows else None
    problem = None
    if latest and latest["status"] in ("quarantined", "failed"):
        problem = f"latest load {latest['status']}: {str(latest.get('reason') or '')[:160]}"
    snap = Snapshot(
        table=table,
        live=live is not None,
        as_of=_iso_day(live["source_last_modified"]) if live else "",
        loaded_rows=live["loaded_rows"] if live else None,
        publisher_rows=(live.get("publisher_rows_after") or live.get("publisher_rows_before"))
        if live
        else None,
        period_min=live["period_min"] if live else None,
        period_max=live["period_max"] if live else None,
        checked_at=_iso_day(checked["finished_at"]) if checked else "",
        latest_problem=problem,
    )
    with _SNAP_LOCK:
        _SNAPSHOTS[table] = (now, snap)
    return snap


class FactsSourceError(RuntimeError):
    pass


def _iso_day(value: Any) -> str:
    if isinstance(value, datetime):
        return value.astimezone(UTC).date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return str(value or "")[:10]


# ── run ──


def current_fiscal_year(today: date | None = None) -> str:
    d = today or datetime.now(UTC).date()
    start = d.year if d.month >= 4 else d.year - 1
    return f"{start}-{(start + 1) % 100:02d}"


def _jsonable(value: Any) -> Any:
    if isinstance(value, Decimal):
        return round(float(value), 2)
    if isinstance(value, datetime | date):
        return value.isoformat()[:10]
    if isinstance(value, list):
        return [_jsonable(v) for v in value]
    return value


def _clean(row: dict[str, Any]) -> dict[str, Any]:
    out = {}
    for k, v in row.items():
        if v is None:
            continue
        if isinstance(v, str) and len(v) > 240:
            v = v[:239] + "…"
        out[k] = _jsonable(v)
    return out


def _run(bq: Any, sql: str, params: list[Any], limit: int) -> list[dict[str, Any]]:
    res = bq.run_bounded_query(
        sql, params=params, timeout_ms=QUERY_TIMEOUT_MS, max_bytes_billed=MAX_BYTES_BILLED, row_limit=limit
    )
    if res.timed_out:
        raise FactsSourceError("query timed out; narrow it (department, fiscal_year, name)")
    if res.error:
        raise FactsSourceError(res.error[:400])
    return list(res.rows)


def _flag_periods(groups: list[dict[str, Any]], q: Query, current_fy: str) -> list[str]:
    """Mark periods still being disclosed. The current fiscal year is in
    progress by definition; a trailing period far below the ones before
    it is flagged too (disclosures land months after the fact)."""
    notes: list[str] = []
    if "fiscal_year" in q.group_by and len(q.group_by) == 1:
        for g in groups:
            fy = g.get("fiscal_year")
            if fy and fy >= current_fy:
                g["in_progress"] = True
        series = [g for g in groups if g.get("fiscal_year") and g["fiscal_year"] < current_fy]
        if len(series) >= 4:
            prior = sorted(float(g.get("value") or 0) for g in series[-4:-1])
            last = series[-1]
            if prior[1] > 0 and float(last.get("value") or 0) < 0.25 * prior[1]:
                last["likely_incomplete"] = True
                notes.append(
                    f"{last['fiscal_year']} is far below the years before it; it may still be filling in"
                )
    return notes


def run(bq: Any, project: str, args: dict[str, Any], *, today: date | None = None) -> dict[str, Any]:
    q = parse_args(args)
    t = q.table
    snap = snapshot(bq, project, t.name)
    if not snap.live:
        return {
            "status": "source_error",
            "reason": "facts_not_loaded",
            "message": (
                f"The {t.title} mirror has no live snapshot yet. Use query_open_canada on "
                f"resource {t.resource_id} (live, may be partial) instead."
            ),
        }
    stmts = build_sql(q, project, with_sample=True)
    totals = _run(bq, *stmts["totals"], limit=1)[0]
    out: dict[str, Any] = {"status": "ok", "table": t.name, "title": t.title}
    tot = _clean(totals)
    out["totals"] = tot
    current_fy = current_fiscal_year(today)
    notes: list[str] = [t.measure_note]
    if "groups" in stmts:
        groups = [_clean(g) for g in _run(bq, *stmts["groups"], limit=MAX_GROUPS + 1)]
        out["group_count_shown"] = min(len(groups), q.limit)
        if len(groups) > q.limit:
            out["more_groups"] = True
            notes.append(f"showing {q.limit} of the groups; totals cover all of them")
        groups = groups[: q.limit]
        if _time_series(q):
            groups.reverse()
        elif q.sort in ("value", "count"):
            # Ranked list: rank 1 is the largest by `sort`; ties share
            # nothing special, they keep SQL order.
            for i, g in enumerate(groups, start=1):
                g["rank"] = i
        if "economic_object" in q.group_by:
            for g in groups:
                g["economic_object_name"] = code_name(str(g.get("economic_object") or "")) or (
                    "no usable code" if g.get("economic_object") is None else "not in the chart of accounts"
                )
        for g in groups:
            for dim in ("fiscal_year", "year", "month"):
                if dim in q.group_by and g.get(dim) is None:
                    g[dim] = "unknown date"
        notes += _flag_periods([g for g in groups if "unknown date" not in g.values()], q, current_fy)
        out["groups"] = groups
    if "rows" in stmts and q.mode != "rows":
        # Largest 3 matching records, kept off the model's result: they
        # let an evaluator re-read the same records from the publisher.
        out["_sample"] = [_clean(r) for r in _run(bq, *stmts["rows"], limit=3)]
    elif "rows" in stmts:
        out["rows"] = [_clean(r) for r in _run(bq, *stmts["rows"], limit=q.limit)]
        if (tot.get("count") or 0) > len(out["rows"]):
            out["rows_note"] = (
                f"{len(out['rows'])} of {tot.get('count'):,} matching records shown (sorted by {q.sort}); "
                "totals cover all of them"
            )
    if "names" in stmts:
        out["name_matches"] = [_clean(r) for r in _run(bq, *stmts["names"], limit=15)]
        if len(out["name_matches"]) > 1:
            notes.append(
                f"'{q.name}' matched {len(out['name_matches'])} distinct names (see name_matches); "
                "pass name_keys to keep only some"
            )
    method = ""
    uncoded_count = 0
    if q.categories:
        cats = "; ".join(c.describe() for c in q.categories)
        codes = [_clean(r) for r in _run(bq, *stmts["category_codes"], limit=12)]
        for r in codes:
            r["name"] = code_name(str(r.get("code") or ""))
        uncoded = _clean(_run(bq, *stmts["uncoded"], limit=1)[0])
        out["category_match"] = {
            "method": "economic_object_code (Government-wide Chart of Accounts)",
            "categories": [
                {"id": c.id, "label": c.label, "level": c.level, "code_count": len(c.codes)}
                for c in q.categories
            ],
            "largest_codes": codes,
            "unclassifiable_in_scope": uncoded,
            "code_list_source": f"[{OBJECT_CODES_TITLE} (open.canada.ca)]({OBJECT_CODES_URL})",
        }
        method = f"selected by economic object code: {cats}"
        uncoded_count = int(uncoded.get("count") or 0)
        if uncoded_count:
            # Some of these may be this kind: the category's totals are a
            # lower bound, and coverage says so (complete=False).
            method += (
                f"; {uncoded_count:,} record(s) matching the other filters have no usable code and "
                "cannot be classified, so totals for this kind are a lower bound"
            )
        notes.append(
            "category totals cover contracts coded to it; describe them as contracts coded as "
            f"{' / '.join(c.label for c in q.categories)}"
        )
    if q.text:
        words = ", ".join(f"'{w}'" for w in q.text)
        where = "/".join(t.text_columns)
        text_method = f"matched the words {words} in {where}; a free-text match, not a code-based category"
        method = f"{method}; {text_method}" if method else text_method
    if q.program:
        out["program_matches"] = [_clean(r) for r in _run(bq, *stmts["programs"], limit=12)]
        prog = " ".join(q.program)
        initials = program_initials(q.program)
        also = f" (or its initials '{initials}')" if initials else ""
        prog_method = (
            f"matched '{prog}'{also} in program names (prog_name_en); a name match, not a program code"
        )
        method = f"{method}; {prog_method}" if method else prog_method
        if len(out["program_matches"]) > 1:
            notes.append(
                f"'{prog}' matched {len(out['program_matches'])} program names (see program_matches); "
                "use filters.prog_name_en to keep exact ones"
            )
    if "country" in stmts:
        out["country_breakdown"] = {
            r["match_basis"]: _clean({"count": r["count"], "value": r["value"]})
            for r in _run(bq, *stmts["country"], limit=5)
        }
        notes.append(
            "included: recipients located in the country and projects named for it delivered by partners "
            "abroad or Global Affairs Canada; excluded: Canadian grants that only mention its name"
        )
    unknown = int(tot.get("unknown_date") or 0)
    if unknown:
        # Placeholder or unparseable dates are NULL in facts.* (raw text in
        # _parse_errors): counted in totals, outside every date range and
        # fiscal-year bucket, and said so.
        notes.append(
            f"{unknown:,} matching record(s) have no usable {t.date_column} (blank or placeholder in the "
            "source): included in totals, not in any year or date range"
        )
    fy_max = tot.get("fy_max")
    if fy_max and fy_max >= current_fy:
        notes.append(
            f"{current_fy} is in progress: records are added each quarter, about a quarter behind, "
            "so its figures will grow"
        )
    if snap.latest_problem:
        notes.append(f"newer publisher data not yet loaded ({snap.latest_problem})")
    if not tot.get("count"):
        out["no_match"] = (
            f"No record in {t.title} matches these filters"
            + (f" for {q.fiscal_year_from} to {q.fiscal_year_to}" if q.fiscal_year_from else "")
            + f" (snapshot as of {snap.as_of}). Say exactly that, scoped to this table and period; "
            "try a broader name/text or another table before concluding."
            + (
                " Program names are matched as published and are often abbreviated: group_by "
                "prog_name_en with the department to see them, then pass filters.prog_name_en."
                if q.program
                else ""
            )
        )
    request = {k: v for k, v in args.items() if v not in (None, "", [], {})}
    out["request"] = request
    out["url"] = t.url
    out["cite_as"] = f"[{t.title} (open.canada.ca)]({t.url})"
    period_start = q.fiscal_year_from or tot.get("fy_min") or ""
    period_end = q.fiscal_year_to or tot.get("fy_max") or ""
    complete = (
        snap.live
        and (snap.publisher_rows is None or snap.loaded_rows == snap.publisher_rows)
        and not uncoded_count
    )
    attach(
        out,
        Coverage(
            source="open.canada.ca",
            dataset=t.title,
            url=t.url,
            as_of=snap.as_of,
            period_start=str(period_start),
            period_end=str(period_end),
            complete=bool(complete),
            rows_seen=int(tot.get("count") or 0),
            rows_total=int(tot.get("count") or 0),
            cap_hit=False,
            note="; ".join(n for n in notes if n)[:600],
            method=method[:400],
        ),
    )
    out["notes"] = notes
    return out


def spot_checks(out: dict[str, Any], table: str) -> list[dict[str, Any]]:
    """A few (id, value) pairs from a result so an evaluator can re-read
    the same records from the publisher's live DataStore."""
    t = TABLES[table]
    checks = []
    for r in ((out.get("rows") or []) + (out.get("_sample") or []))[:3]:
        if r.get(t.id_column) is not None and r.get(t.value_column) is not None:
            checks.append(
                {
                    "resource_id": t.resource_id,
                    "id_column": t.id_column,
                    "id": r[t.id_column],
                    "owner_org": r.get("owner_org"),
                    "value_column": t.value_column,
                    "value": r[t.value_column],
                }
            )
    return checks


QUERY_FEDERAL_SPENDING: dict[str, Any] = {
    "name": "query_federal_spending",
    "description": (
        "EXACT totals and records from four federal proactive-disclosure tables, mirrored in full every "
        "night from open.canada.ca and reconciled to the publisher's row count (so totals cover every "
        "published row; the result's coverage says so). Use this FIRST for any question about federal "
        "money to or from someone: grants and contributions (who got money, how much, by program, "
        "riding, province, country), contracts over $10K (vendors, e.g. McKinsey, Deloitte; by "
        "department), and the travel and hospitality expenses of ministers, the Prime Minister, exempt "
        "staff and senior officials. Prefer it over query_open_canada and over web search for these "
        "four tables.\n"
        "tables: grants (value = agreement_value, latest amendment only), contracts (value = "
        "contract_value incl. amendments; awarded value, NOT payments), travel (value = total, plus "
        "airfare/lodging/meals...), hospitality (value = total).\n"
        "name: a recipient/vendor (organisation) or traveller/host (person) name; matched word by word "
        "on normalised spellings, and name_matches lists every spelling included. department: owner_org "
        "code (pco-bcp = Privy Council Office, which files the Prime Minister's travel and hospitality) or "
        "words of the department name. Fiscal years run April-March, written '2023-24'. For 'last year' "
        "ask group_by fiscal_year and read the last complete years; the current fiscal year is in "
        "progress. mode 'rows' lists individual records (largest or newest first). Report the coverage "
        "note's caveats in the answer (e.g. contract value is not payments).\n"
        "KIND of contract (professional services, IT consulting, management consulting, construction, "
        "engineering, temporary help, translation, equipment...): pass `category`, which selects by the "
        "contract's economic object code from the Government-wide Chart of Accounts; do not use `text` for "
        "a kind of contract. 'Professional services' = professional_services (all of standard object 04). "
        "For a narrower kind pass its report object (management_consulting, informatics_services, "
        "engineering_and_architectural_services, construction_services, temporary_help_services, ...) or a "
        "4-digit code (0473 = IT and telecommunications consultants); several values are OR'd. Construction "
        "spans construction_services (0881) and acquisition_of_engineering_works / "
        "acquisition_of_non_residential_buildings: say which you used. To find codes, group_by "
        "economic_object (each group is named). KIND of grant: `program` (words of the program name).\n"
        "RANKING (top N departments or recipients by a kind): one call with the kind's filter, group_by "
        "['department'] (or ['name']), sort 'value', limit N; groups come back ranked (rank 1 = largest) "
        "with department_name. `text` stays the right filter on any table for a topic or item named in "
        "descriptions (coffee, donuts, a project, a place, a purpose); for contracts, use it for a kind only "
        "when no category fits, and say it is a word match. State the selection method from "
        "coverage.method in one short clause."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["table"],
        "properties": {
            "table": {"type": "string", "enum": sorted(TABLES)},
            "name": {"type": "string", "description": "Recipient, vendor, traveller or host name."},
            "name_keys": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Exact keys from a previous result's name_matches, to keep only those.",
            },
            "department": {
                "type": "string",
                "description": "owner_org code (e.g. pco-bcp, dnd-mdn) or words of its name.",
            },
            "text": {
                "type": "string",
                "description": (
                    "Words that must all appear in titles/descriptions/purpose (free-text match), e.g. "
                    "'coffee' in hospitality. For a kind of contract prefer category."
                ),
            },
            "category": {
                "type": "array",
                "items": {"type": "string"},
                "maxItems": 6,
                "description": (
                    "contracts only: kinds of contract by economic object code. Standard objects: "
                    "professional_services (04), transportation_communications (02), information (03), "
                    "rentals (05), repair_maintenance (06), utilities_materials_supplies (07), "
                    "land_buildings_works (08), machinery_equipment (09). Report objects, e.g. "
                    "management_consulting, informatics_services, engineering_and_architectural_services, "
                    "construction_services, temporary_help_services, legal_services, business_services, "
                    "scientific_and_research_services, training_and_educational_services, "
                    "interpretation_and_translation_services, protection_services, "
                    "acquisition_of_informatics_equipment_and_parts, acquisition_of_engineering_works, "
                    "acquisition_of_non_residential_buildings. Or a 4-digit code (0473)."
                ),
            },
            "program": {
                "type": "string",
                "description": "grants only: words that must all appear in the program name (prog_name_en).",
            },
            "filters": {
                "type": "object",
                "description": (
                    "Exact-match column filters (value or list). grants: recipient_country (ISO2), "
                    "recipient_province (ON, QC...), recipient_type, agreement_type (G grant, C "
                    "contribution, O other), federal_riding_number, prog_name_en. contracts: "
                    "solicitation_procedure, commodity_type (S/G/C, too broad for a kind of contract), "
                    "country_of_vendor, reporting_period, economic_object_code. "
                    "travel/hospitality: title_en (e.g. 'Prime Minister'), disclosure_group."
                ),
            },
            "fiscal_year": {"type": "string", "description": "One fiscal year, e.g. 2023-24."},
            "fiscal_year_from": {"type": "string"},
            "fiscal_year_to": {"type": "string"},
            "date_from": {"type": "string", "description": "YYYY-MM-DD on the record's start/contract date."},
            "date_to": {"type": "string"},
            "min_value": {"type": "number"},
            "country": {
                "type": "object",
                "description": "grants only: money to a country, {code: ISO2, name: English name}.",
                "properties": {"code": {"type": "string"}, "name": {"type": "string"}},
                "required": ["code", "name"],
            },
            "group_by": {
                "type": "array",
                "items": {"type": "string"},
                "maxItems": 2,
                "description": (
                    "Up to 2 of: fiscal_year, year, month, department, name, plus grants: "
                    "recipient_country, recipient_province, recipient_type, agreement_type, prog_name_en, "
                    "federal_riding_name_en, recipient_city; contracts: solicitation_procedure, "
                    "commodity_type, country_of_vendor, instrument_type, description_en, economic_object; "
                    "travel: title_en, "
                    "destination_en; hospitality: title_en, location_en, vendor_en."
                ),
            },
            "mode": {"type": "string", "enum": ["summary", "rows"]},
            "sort": {"type": "string", "enum": ["value", "count", "group", "date"]},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            "include_all_amendments": {
                "type": "boolean",
                "description": "Rarely needed: count every amendment row.",
            },
        },
    },
}


def run_query_federal_spending(*, ctx: Any, args: dict[str, Any]) -> dict[str, Any]:
    """Tool entry point (registered in agent_tools)."""
    from semantic_enrich.core import agent_events
    from semantic_enrich.core.agent_tools import InvalidToolArgsError

    project = str(ctx.settings.gcp_project_id or "maplequery")
    try:
        out = run(ctx.bq, project, args)
    except FactsArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except FactsSourceError as exc:
        return {
            "status": "source_error",
            "reason": "facts_query_failed",
            "message": f"The facts query failed ({exc}). Fix the argument it names or narrow the query.",
        }
    if out.get("status") != "ok":
        return out
    table = str(out["table"])
    checks = spot_checks(out, table)
    out.pop("_sample", None)
    shown = out.get("groups") or out.get("rows") or [out.get("totals") or {}]
    ctx.emit(
        agent_events.SourceData(
            source="facts",
            table_id=f"facts.{table}",
            title=str(out["title"]),
            url=str(out["url"]),
            # What the tool told the model (measure, scope, in-progress
            # periods, matched names) travels with the rows, so the
            # evidence a reader or grader sees carries the same caveats.
            request={
                **out["request"],
                "spot_checks": checks,
                "totals": out.get("totals"),
                "notes": out.get("notes"),
                "coverage": out.get("coverage"),
                "name_matches": out.get("name_matches"),
            },
            row_count=len(shown),
            rows=list(shown)[:500],
        )
    )
    return out


QUERY_FEDERAL_SPENDING_SPEC = ToolSpec(
    name="query_federal_spending",
    description=str(QUERY_FEDERAL_SPENDING["description"]),
    parameters=dict(QUERY_FEDERAL_SPENDING["parameters"]),
    impl=run_query_federal_spending,
    source="facts",
)
