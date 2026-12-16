"""OpenAI tool schemas + implementations for the agent loop.

Four tools. Names and schemas are frozen — prompt quality tuning
depends on them staying stable. Implementation-side, every tool:

- Validates its arguments against the JSON schema at the runtime
  boundary (Structured Outputs enforces it vendor-side, but the loop
  double-checks so a schema drift becomes a `tool_error`, not a
  Python exception).
- Returns a JSON-serializable dict that goes back to the model as the
  next-turn tool result.
- Emits events into the loop's event bus for the UI-facing SSE stream.

The tools are pure functions of a `ToolContext`; the loop owns the
per-turn mutable state.
"""

from __future__ import annotations

import re
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import sqlglot
import sqlglot.expressions as exp
from google.cloud import bigquery

from semantic_enrich.clients.bq import BqClient
from semantic_enrich.clients.openai import OpenAIClient
from semantic_enrich.clients.opencanada import (
    OpenCanadaClient,
    OpenCanadaError,
    RealOpenCanadaClient,
)
from semantic_enrich.clients.parliament import (
    ParliamentClient,
    ParliamentError,
    RealParliamentClient,
)
from semantic_enrich.clients.statcan import (
    RealStatCanClient,
    StatCanClient,
    StatCanError,
)
from semantic_enrich.config.settings import Settings
from semantic_enrich.core import (
    agent_events,
    calculator,
    coverage,
    facts_tools,
    opencanada_tools,
    parliament_tools,
    statcan_tools,
    tool_registry,
)

# What counts as a synthesised positional name is owned by
# `header_recovery`, which also has to reason about it; this module keeps
# the import so callers that already reach for it here still resolve.
from semantic_enrich.core.column_match import is_exact, match_columns
from semantic_enrich.core.header_recovery import (
    GENERATED_COL_RE,
    detect_header,
    generated_header_ratio,
)
from semantic_enrich.core.retrieval import (
    DocumentRead,
    embed_question,
    retrieve_columns,
    retrieve_documents_with_samples,
    retrieve_packages,
)
from semantic_enrich.core.sql_executor import execute as execute_sql
from semantic_enrich.core.sql_guard import guard
from semantic_enrich.core.sql_header_alias import (
    apply_recovered_names,
    extract_inlined_document_ids,
    extract_json_path_columns,
)

# Normalization lives in `sql_normalize` so the eval runner shares it;
# the `as` re-exports keep this module the import surface for tests
# and callers that predate the split.
from semantic_enrich.core.sql_normalize import (
    _mask_string_literals as _mask_string_literals,
)
from semantic_enrich.core.sql_normalize import (
    _quote_json_path as _quote_json_path,
)
from semantic_enrich.core.sql_normalize import (
    autoquote_json_paths as autoquote_json_paths,
)
from semantic_enrich.core.sql_normalize import (
    normalize_sql as normalize_sql,
)
from semantic_enrich.core.sql_normalize import (
    normalize_table_references as normalize_table_references,
)
from semantic_enrich.providers import braintrust_tracing
from semantic_enrich.providers.logging import get_logger

TOOL_NAMES = (
    "search_datasets",
    "search_columns",
    "list_documents",
    "sample_rows",
    "run_sql",
    "describe_corpus",
    "search_statcan_tables",
    "describe_statcan_table",
    "get_statcan_data",
    "search_open_canada",
    "describe_open_canada_table",
    "query_open_canada",
    "calculate",
    "find_politician",
    "parliament_votes",
    "find_bills",
    "politician_speeches",
)

_LOG = get_logger("semantic_enrich.agent_tools")


# ── OpenAI tool schemas (frozen) ──


def tool_schemas() -> list[dict[str, Any]]:
    """Return the list of tool definitions wrapped in OpenAI's outer
    `{"type": "function", "function": …}` envelope.

    A new list is returned on each call so callers can't mutate the
    shared template."""
    return [
        {"type": "function", "function": _SEARCH_DATASETS},
        {"type": "function", "function": _SEARCH_COLUMNS},
        {"type": "function", "function": _LIST_DOCUMENTS},
        {"type": "function", "function": _SAMPLE_ROWS},
        {"type": "function", "function": _RUN_SQL},
        {"type": "function", "function": _DESCRIBE_CORPUS},
        {"type": "function", "function": _SEARCH_STATCAN_TABLES},
        {"type": "function", "function": _DESCRIBE_STATCAN_TABLE},
        {"type": "function", "function": _GET_STATCAN_DATA},
        {"type": "function", "function": _SEARCH_OPEN_CANADA},
        {"type": "function", "function": _DESCRIBE_OPEN_CANADA_TABLE},
        {"type": "function", "function": _QUERY_OPEN_CANADA},
        {"type": "function", "function": _CALCULATE},
        {"type": "function", "function": _FIND_POLITICIAN},
        {"type": "function", "function": _PARLIAMENT_VOTES},
        {"type": "function", "function": _FIND_BILLS},
        {"type": "function", "function": _POLITICIAN_SPEECHES},
    ]


_SEARCH_DATASETS: dict[str, Any] = {
    "name": "search_datasets",
    "description": (
        "Semantic search over dataset summaries. Returns the top-k "
        "package candidates by cosine similarity to the query. Use "
        "this to discover which datasets might contain data relevant "
        "to the user's question. Call once per distinct sub-question."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {
                "type": "string",
                "description": (
                    "Natural-language description of what the user "
                    "wants. Rephrase in your own words to maximize "
                    "retrieval quality."
                ),
            },
            "k": {
                "type": "integer",
                "minimum": 1,
                "maximum": 10,
                "default": 5,
            },
        },
    },
}


_SEARCH_COLUMNS: dict[str, Any] = {
    "name": "search_columns",
    "description": (
        "Scoped semantic search over columns for one or more packages. "
        "Use after search_datasets to find which columns in the "
        "candidate packages match the question. Do not call this "
        "without first calling search_datasets in the same turn."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["package_ids", "query"],
        "properties": {
            "package_ids": {
                "type": "array",
                "items": {"type": "string"},
                "minItems": 1,
                "maxItems": 10,
            },
            "query": {"type": "string"},
            "k": {
                "type": "integer",
                "minimum": 1,
                "maximum": 30,
                "default": 15,
            },
        },
    },
}


_LIST_DOCUMENTS: dict[str, Any] = {
    "name": "list_documents",
    "description": (
        "List loaded `raw.documents` rows for one or more candidate "
        "packages, together with each doc's actual JSON key set. Every "
        "run_sql needs a LITERAL `document_id IN (...)` filter picked "
        "from this tool's output — raw.rows is clustered by document_id "
        "and only a literal IN-list gets plan-time pruning. Also use "
        "the per-doc `columns` list to check that the columns you want "
        "actually appear in the doc you inline (different docs in the "
        "same package can have disjoint key sets). When a doc carries "
        "`column_names_recovered`, those names were INFERRED from the "
        "document's own header row, not published as metadata — the "
        "keys in `columns` remain what the stored row holds. Say so if "
        "a recovered name is load-bearing in your answer, and check it "
        "against `column_samples` if it looks wrong."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["package_ids"],
        "properties": {
            "package_ids": {
                "type": "array",
                "items": {"type": "string"},
                "minItems": 1,
                "maxItems": 10,
            },
            "required_columns": {
                "type": "array",
                "items": {"type": "string"},
                "description": (
                    "Only return documents whose columns contain every "
                    "listed name. Use when you already know which "
                    "columns your SQL will reference — the returned "
                    "documents are then guaranteed safe to inline "
                    "together for those columns. Pass names you have "
                    "actually seen in a `columns` list, not words taken "
                    "from the question: a name that matches nothing does "
                    "not narrow anything, and never means the data is "
                    "absent."
                ),
            },
        },
    },
}


_SAMPLE_ROWS: dict[str, Any] = {
    "name": "sample_rows",
    "description": (
        "Fetch a small sample of rows from a single package. Rows come "
        "back with their `document_id` and the row body parsed as a "
        "JSON object. Use to check real column names and value shapes "
        "before writing SQL."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["package_id"],
        "properties": {
            "package_id": {"type": "string"},
            "n": {
                "type": "integer",
                "minimum": 1,
                "maximum": 10,
                "default": 5,
            },
        },
    },
}


_RUN_SQL: dict[str, Any] = {
    "name": "run_sql",
    "description": (
        "Execute one SELECT statement against BigQuery. Must reference "
        "only tables in the `raw` and `semantic` datasets. Must include "
        "LIMIT 100 or lower. If the previous run_sql returned zero "
        "rows or an error, do not retry with a trivial edit — "
        "reconsider your candidate columns or packages first."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["sql", "rationale"],
        "properties": {
            "sql": {"type": "string"},
            "rationale": {
                "type": "string",
                "description": (
                    "1-2 sentences on what this query is expected to "
                    "return and why you picked these tables/columns."
                ),
            },
        },
    },
}


_DESCRIBE_CORPUS: dict[str, Any] = {
    "name": "describe_corpus",
    "description": (
        "Statistics about the MapleQuery corpus: dataset, document, "
        "and row counts, and data freshness. Use for questions about "
        "the corpus itself rather than about the data content."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": [],
        "properties": {},
    },
}


_SEARCH_STATCAN_TABLES: dict[str, Any] = {
    "name": "search_statcan_tables",
    "description": (
        "Search Statistics Canada's ~8,000 official statistical tables, "
        "read live from StatCan. Use for economy-wide statistics: "
        "inflation/CPI (incl. food, shelter, gasoline components), GDP and "
        "GDP per capita, income, wages, employment, population and its "
        "components (immigration, births, deaths), housing starts, trade "
        "by country and product, government revenue, spending by function "
        "(health, defence ...), debt and deficits. Query with StatCan "
        "vocabulary (e.g. 'consumer price index', 'components of "
        "demographic growth', 'housing starts', 'merchandise trade by "
        "country', 'government finance statistics').\n"
        "Common tables (use directly with describe_statcan_table):\n"
        "  18-10-0004-01 CPI monthly: all-items, food, food from stores, "
        "shelter, gasoline; by province\n"
        "  18-10-0005-01 CPI annual average\n"
        "  36-10-0706-01 GDP per capita and per capita indicators "
        "(incl. real household disposable income per capita)\n"
        "  36-10-0663-01 household income, consumption, saving by "
        "quintile, per household\n"
        "  17-10-0008-01 components of population growth, annual "
        "(immigrants, non-permanent residents, births, deaths)\n"
        "  17-10-0009-01 population, quarterly, Canada and provinces\n"
        "  34-10-0126-01 housing starts and completions, annual, by "
        "province\n"
        "  12-10-0171-01 merchandise trade by country, annual\n"
        "  10-10-0016-01 federal government finance: revenue (incl. "
        "customs import duties), expense, debt\n"
        "  10-10-0024-01 government spending by function (health, "
        "defence, education) for the FEDERAL government and each other "
        "level\n"
        "  10-10-0005-01 spending by function, all governments combined\n"
        "  10-10-0002-01 central government debt, monthly\n"
        "  36-10-0673-01 who holds government debt securities (issuer: "
        "General governments)\n"
        "  18-10-0007-01 CPI basket weights: a component's contribution "
        "= weight x its change / all-items change\n"
        "  14-10-0287-01 labour force, monthly"
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {"type": "string", "description": "Search phrase."},
            "k": {
                "type": "integer",
                "minimum": 1,
                "maximum": 15,
                "description": "Number of candidates (default 8).",
            },
        },
    },
}


_DESCRIBE_STATCAN_TABLE: dict[str, Any] = {
    "name": "describe_statcan_table",
    "description": (
        "Dimensions and member ids of one StatCan table, needed before "
        "get_statcan_data. Large dimensions are truncated to the members "
        "matching member_filter plus top-level members; pass "
        "member_filter (e.g. 'Ontario food United States') to surface "
        "the members you need."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["product_id"],
        "properties": {
            "product_id": {
                "type": "string",
                "description": "8-digit product id (18100004) or table id (18-10-0004-01).",
            },
            "member_filter": {
                "type": "string",
                "description": "Words to match against member names in large dimensions.",
            },
        },
    },
}


_GET_STATCAN_DATA: dict[str, Any] = {
    "name": "get_statcan_data",
    "description": (
        "Fetch values for up to 12 series from one StatCan table. Each "
        "series is a list of member ids, exactly one per dimension, in "
        "dimension order (from describe_statcan_table). Give "
        "start_period (and optionally end_period) for a time range, or "
        "latest_n for the most recent periods. Values are already in "
        "base units (StatCan's 'thousands'/'millions' multiplied out); "
        "each series still carries its unit (dollars, persons, an index)."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["product_id", "series"],
        "properties": {
            "product_id": {"type": "string"},
            "series": {
                "type": "array",
                "minItems": 1,
                "maxItems": 12,
                "items": {"type": "array", "items": {"type": "integer"}},
            },
            "start_period": {
                "type": "string",
                "description": "Earliest period, e.g. 2015 or 2015-01.",
            },
            "end_period": {
                "type": "string",
                "description": "Latest period, e.g. 2024 or 2024-12.",
            },
            "latest_n": {
                "type": "integer",
                "minimum": 1,
                "maximum": 1000,
                "description": "Most recent N periods when no start_period is given (default 12).",
            },
        },
    },
}


_SEARCH_OPEN_CANADA: dict[str, Any] = {
    "name": "search_open_canada",
    "description": (
        "Search the full open.canada.ca catalogue live (tens of thousands "
        "of datasets, including tables too large for the warehouse). "
        "Returns packages with their queryable DataStore resources. "
        "Use when search_datasets finds nothing usable."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {"type": "string"},
            "k": {"type": "integer", "minimum": 1, "maximum": 10},
        },
    },
}


_DESCRIBE_OPEN_CANADA_TABLE: dict[str, Any] = {
    "name": "describe_open_canada_table",
    "description": (
        "Columns, row count and 3 sample rows of one open.canada.ca "
        "DataStore resource. Call before query_open_canada."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["resource_id"],
        "properties": {"resource_id": {"type": "string"}},
    },
}


_QUERY_OPEN_CANADA: dict[str, Any] = {
    "name": "query_open_canada",
    "description": (
        "Filter and aggregate one open.canada.ca DataStore resource live. "
        "Server-side: `filters` (exact match, value or list of values) and "
        "`text` (word search within a column, e.g. "
        '{"agreement_title_en": "Ukraine"}). Then on our side: `where` '
        "(=, !=, >, >=, <, <=, contains, starts_with), `dedupe` (keep the "
        'latest amendment per agreement: {"key": "ref_number", '
        '"order": "amendment_number"} for grants and contracts — always '
        "use it before summing their values), `group_by` (columns, or "
        "derived `year:<date col>`, `fiscal_year:<date col>`, "
        "`month:<date col>`) and `sum_columns`. Aggregation reads at most "
        "30,000 matching rows; narrow with filters first. Contracts is "
        "slow on open.canada.ca: always filter it by owner_org. For "
        "'last year' questions do not filter to one period: group by "
        "fiscal_year and read the last few (newest may be incomplete).\n"
        "Money to a country (grants only): pass `country` "
        '{"code": "<ISO 2-letter>", "name": "<English name>"} instead of '
        "text. It reads recipients located there plus projects named for "
        "it abroad, de-duplicated, tags each row `match_basis`, and reports "
        "Canadian grants that only mention the word separately.\n"
        "Well-known resources:\n"
        "  1d15a62f-5656-49ad-8c88-f40ce689d831: Grants and Contributions (recipient, country, value)\n"
        "  fac950c0-00d5-4ec1-a4d3-9cbebf98a305: Contracts over $10,000 (vendor, buyer, value)\n"
        "  8282db2a-878f-475c-af10-ad56aa8fa72c: Travel Expenses (official, purpose, cost)\n"
        "  7b301f1a-2a7a-48bd-9ea9-e0ac4a5313ed: Hospitality Expenses\n"
        "  a811cac0-2a2a-4440-8a81-2994fc753171: Annual Expenditures on Travel, Hospitality and Conferences\n"
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["resource_id"],
        "properties": {
            "resource_id": {"type": "string"},
            "country": {
                "type": "object",
                "properties": {"code": {"type": "string"}, "name": {"type": "string"}},
                "required": ["code", "name"],
            },
            "filters": {"type": "object"},
            "text": {"type": "object"},
            "where": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "column": {"type": "string"},
                        "op": {"type": "string"},
                        "value": {},
                    },
                    "required": ["column", "op", "value"],
                },
            },
            "fields": {"type": "array", "items": {"type": "string"}},
            "group_by": {"type": "array", "items": {"type": "string"}},
            "sum_columns": {"type": "array", "items": {"type": "string"}},
            "dedupe": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "order": {"type": "string"},
                },
                "required": ["key", "order"],
            },
            "sort": {"type": "string", "description": "e.g. 'agreement_value desc'"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 50},
        },
    },
}


_CALCULATE: dict[str, Any] = {
    "name": "calculate",
    "description": (
        "Evaluate arithmetic exactly. Use for EVERY derived figure "
        "(shares, per capita, percent change, real change, sums): one "
        "call can take several labelled expressions. Numbers, + - * / ** "
        "( ) and round/abs/min/max only. Real change example: "
        "(42737/31423) / (164.2/126.6) - 1."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["expressions"],
        "properties": {
            "expressions": {
                "type": "object",
                "description": 'label -> expression, e.g. {"us_share": "562.7/778.0*100"}',
            }
        },
    },
}


_FIND_POLITICIAN: dict[str, Any] = {
    "name": "find_politician",
    "description": (
        "Look up a federal MP (current, or former with include_former) by "
        "name or riding. Returns the `politician` slug the other "
        "Parliament tools take, plus party, riding and province."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {"type": "string", "description": "A name or riding."},
            "include_former": {"type": "boolean"},
        },
    },
}


_PARLIAMENT_VOTES: dict[str, Any] = {
    "name": "parliament_votes",
    "description": (
        "Recorded House of Commons votes. With `politician` (a name or "
        "the slug from find_politician): how "
        "that MP voted (their_ballot), newest first. With `bill` (C-4, "
        "S-209 or 45-1/C-4): every vote on the bill with result and a "
        "per-party breakdown; with both, that MP's ballot on each. "
        "Neither: the latest votes of the session."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": [],
        "properties": {
            "politician": {"type": "string"},
            "bill": {"type": "string"},
            "session": {"type": "string", "description": "e.g. 45-1; default current"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 50},
        },
    },
}


_FIND_BILLS: dict[str, Any] = {
    "name": "find_bills",
    "description": (
        "Find bills by words in their title, or by number (C-4, 45-1/C-4). "
        "Returns status: introduced date, whether it became law, sponsor, "
        "number of recorded votes."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["query"],
        "properties": {
            "query": {"type": "string"},
            "session": {"type": "string", "description": "e.g. 44-1; default current"},
        },
    },
}


_POLITICIAN_SPEECHES: dict[str, Any] = {
    "name": "politician_speeches",
    "description": (
        "What an MP said in the House (Hansard), newest first: excerpts "
        "with date, debate topic and link, from the last 8 sitting days "
        "of Hansard only (older debates: fetch_gov_document on "
        "ourcommons.ca). `query` keeps speeches about a subject; `since` "
        "is an ISO date."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["politician"],
        "properties": {
            "politician": {"type": "string"},
            "query": {"type": "string"},
            "since": {"type": "string"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 15},
        },
    },
}


_PERSON_RECORD: dict[str, Any] = {
    "name": "person_record",
    "description": (
        "A federal politician's linked public record from the curated "
        "warehouse: Commons terms (party, riding as context), and money "
        "received as a candidate or leadership/nomination contestant "
        "(Elections Canada), totalled PER RETURN with contributor types "
        "and the largest organization contributors; and House of Commons "
        "office expenses per quarter (salaries, travel, hospitality, "
        "contracts) beside the median MP that quarter. Never add amounts "
        "across a leadership campaign's weekly reports and its final "
        "return: they overlap. Individual donors are counted, never "
        "named. Takes the `politician` slug from find_politician."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["politician"],
        "properties": {
            "politician": {"type": "string"},
            "since": {
                "type": "string",
                "description": "ISO date; returns filed on or after it",
            },
        },
    },
}


# ── Runtime types ──


@dataclass(frozen=True)
class SearchOutcome:
    """One search_datasets call's retrieval verdict, kept on the loop
    state so the reformulation policy (loop-side) and the guidance
    selection (tool-side) read the same history."""

    query: str
    normalized_query: str
    top_similarity: float | None
    weak: bool


def normalize_search_query(query: str) -> str:
    """Case-folded, whitespace-collapsed form used for the
    duplicate-query guard. Two queries that normalize equal are 'the
    same search' — re-running one returns the cached result."""
    return " ".join(query.casefold().split())


@dataclass
class LoopState:
    """Per-turn mutable state threaded through every tool call.

    The loop owns this; tools read/write. Keeps tool implementations
    pure functions of their arguments — no hidden module globals."""

    conversation_id: str
    turn_id: str
    question: str
    question_vec: list[float] | None = None
    known_package_ids: set[str] = field(default_factory=set)
    known_document_ids: set[str] = field(default_factory=set)
    # doc_id → the actual JSON key set for that doc, as surfaced by
    # list_documents. Consumed by the run_sql doc/column pairing check
    # so a `JSON_VALUE(..., '$.<col>')` reference against a doc whose
    # `columns` list doesn't include `<col>` is caught as a tool error
    # rather than silently returning all-NULL.
    doc_columns: dict[str, list[str]] = field(default_factory=dict)
    # ── derivation-capture metadata (loop v2) ──
    # Populated as a side effect of the tools that already fetch this
    # data, so the deterministic derivation builder resolves provenance
    # and unit scale without any extra query. doc_id → package/title/
    # row_count from list_documents; column_name → semantic metadata
    # from search_columns (best-effort, keyed by bare name).
    doc_package: dict[str, str] = field(default_factory=dict)
    doc_title: dict[str, str] = field(default_factory=dict)
    doc_row_count: dict[str, int] = field(default_factory=dict)
    # ── header recovery (side effect of list_documents, same pattern) ──
    # doc_id → {positional key: the name its real header row gives it}.
    # The SQL path reads this to translate a name the model was shown
    # back into the key the stored row actually has.
    doc_recovered_names: dict[str, dict[str, str]] = field(default_factory=dict)
    # doc_id → the index of that real header row. The rows at or above
    # it are preamble: harmless in SUM (their text casts to NULL) and
    # not harmless in COUNT.
    doc_header_row: dict[str, int] = field(default_factory=dict)
    column_metadata: dict[str, dict[str, Any]] = field(default_factory=dict)
    tool_call_count: int = 0
    sql_execution_count: int = 0
    tokens_in_total: int = 0
    tokens_out_total: int = 0
    dollars_spent: float = 0.0
    tool_call_ids: list[str] = field(default_factory=list)
    # ── retrieval-resilience policy state ──
    # Every search_datasets verdict this turn, in call order.
    search_outcomes: list[SearchOutcome] = field(default_factory=list)
    # normalized query → the result payload already returned for it
    # (duplicate-query guard: identical re-searches replay from here
    # instead of re-embedding and re-querying).
    search_results: dict[str, dict[str, Any]] = field(default_factory=dict)
    # True once any weak-retrieval signal fired this turn (a weak
    # search verdict, or list_documents coming back with zero usable
    # docs). Gates the loop's free-reformulation-retry slot.
    weak_signal_seen: bool = False
    # Mirrored from the turn context by the v2 loop before each tool
    # batch; guidance switches to the clarify steer once this reaches
    # agent_max_reformulations. Stays 0 under the v1 loop, which ships
    # verdicts but does not enforce the policy.
    reformulations_used: int = 0
    # True when the previous turn already ended in a clarifying
    # question: the cap-reached guidance then drops the clarify option
    # and requires a best-effort caveated answer instead.
    prior_clarify: bool = False
    # Set when the cap-reached guidance was served; the turn record
    # uses it to tag a question-shaped final message as a clarify.
    clarify_steer_issued: bool = False
    # StatCan tables read this turn: table_id → title. Citations and the
    # evidence footer read it; the warehouse-side package sets above
    # never hold StatCan ids, so suggestion chips never scope to them.
    statcan_tables: dict[str, str] = field(default_factory=dict)
    # open.canada.ca DataStore resources read live: resource_id → title.
    opencanada_tables: dict[str, str] = field(default_factory=dict)
    # Parliament records cited this turn: ourcommons.ca / parl.ca URL → label.
    parliament_refs: dict[str, str] = field(default_factory=dict)
    # ── best-effort research (2026-12) ──
    # Every http(s) URL any tool returned this turn. The answer
    # post-pass keeps a link only if it is in here or on the government
    # allowlist.
    returned_urls: set[str] = field(default_factory=set)
    # Dollars spent inside tools (nested model calls, hosted web search),
    # added to the turn's cost.
    extra_dollars: float = 0.0
    # search_government_web results by normalized query (per-turn dedupe).
    web_results: dict[str, dict[str, Any]] = field(default_factory=dict)


EmitFn = Callable[[agent_events.AgentEvent], None]


@dataclass
class ToolContext:
    """Everything a tool needs to run. Constructed once per turn."""

    bq: BqClient
    openai_client: OpenAIClient
    settings: Settings
    state: LoopState
    emit: EmitFn
    # Exported turn-span string for explicit tool-span parenting. None
    # when tracing is off or the caller drives `run_turn` untraced.
    trace_parent: str | None = None
    # Live StatCan client. None = the process-wide default, so the many
    # places that build a ToolContext don't each have to thread one.
    statcan: StatCanClient | None = None
    # Live open.canada.ca client; None = the process-wide default.
    opencanada: OpenCanadaClient | None = None
    # Live House of Commons / LEGISinfo client; None = the process-wide default.
    parliament: ParliamentClient | None = None


class InvalidToolArgsError(ValueError):
    """Tool argument validation failed at the runtime boundary."""


# ── Tool implementations ──

# Weak-retrieval guidance, chosen per result so the model never has to
# compare similarity floats against a remembered threshold: the verdict
# and the next move ship in-band with the tool result.
_GUIDANCE_REFORMULATE = (
    "No candidate is a confident match. Reformulate once (synonyms, "
    "official program names, issuing-department terms, broader "
    "phrasing) and search again before concluding the data is missing."
)
_GUIDANCE_DUPLICATE = "identical query; rephrase with different vocabulary or ask the user"
_GUIDANCE_CLARIFY = (
    "Do not search again. Either proceed with the best available "
    "candidate — list its documents, run your SQL, and state clearly "
    "what the data does and doesn't cover — or ask the user ONE "
    "clarifying question that would let you search better (e.g. "
    "program name, department, timeframe)."
)
_GUIDANCE_BEST_EFFORT = (
    "Do not search again, and do not ask another clarifying question "
    "— the user has already answered one. Proceed with the best "
    "available candidate: list its documents, run your SQL, and state "
    "clearly what the data does and doesn't cover."
)
_GUIDANCE_NO_USABLE_DOCS = (
    "No usable documents for this package selection. Reconsider your "
    "package choice, or reformulate your dataset search with different "
    "vocabulary."
)
# The failure this exists for: the model names columns from the words in
# the question ("Expenditures", "Department"), the real headers are
# "2023-24 Expenditures" and "Department, Agency or Crown corporation",
# and an empty filter result reads as "the data is not here". It is not a
# retrieval problem and must not be answered like one — telling a
# user-scoped turn to reconsider its package ends the turn.
_GUIDANCE_NO_COLUMN_MATCH = (
    "Not one of your required_columns resembles any column in these "
    "documents — see their `columns` lists. That is either the wrong "
    "vocabulary or the wrong package, and unlike a partial match it does "
    "not say which. Read the columns above first; if nothing there can "
    "answer the question, reformulate your dataset search."
)
_GUIDANCE_COLUMN_VOCABULARY = (
    "Your required_columns were guesses at what the columns are called, "
    "and at least one of them matches nothing in these documents. See "
    "`unmatched_columns` for which, and `column_availability` for where "
    "the others live. Do NOT conclude the data is missing, and do NOT "
    "change packages: read the `columns` list of each document above and "
    "write SQL against the names it actually has. A word from the "
    "question is a concept to map onto a real column, not a column name "
    "— 'department' is usually a column called Organization, 'spending' "
    "or 'expenditures' is usually a named fiscal-year column."
)
_GUIDANCE_COLUMN_INEXACT = (
    "No single document has all of your required_columns under those "
    "literal names, but each one matches a real column somewhere — see "
    "`column_matches` for the mapping, document by document. The listing "
    "was NOT narrowed, because choosing for you would mean guessing "
    "which document you meant. Pick one and use the exact names from its "
    "own `columns` list; run_sql rejects any other spelling."
)


def _weak_guidance(
    state: LoopState,
    settings: Settings,
    *,
    reformulate_text: str = _GUIDANCE_REFORMULATE,
) -> str:
    """Pick the guidance string for a weak retrieval signal based on
    how much of the reformulation budget this turn has already spent."""
    if state.reformulations_used < settings.agent_max_reformulations:
        return reformulate_text
    state.clarify_steer_issued = True
    if state.prior_clarify:
        return _GUIDANCE_BEST_EFFORT
    return _GUIDANCE_CLARIFY


def run_search_datasets(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    query = _require_str(args, "query")
    k = _optional_int(args, "k", default=5, min_=1, max_=10)
    normalized = normalize_search_query(query)

    # Duplicate-query guard: an identical re-search replays the prior
    # result (no re-embed, no BQ query, no repeated ranking events)
    # with guidance to actually change vocabulary. It still counts
    # against the tool budget — thrash must not be free.
    cached = ctx.state.search_results.get(normalized)
    if cached is not None:
        replay = dict(cached)
        replay["guidance"] = _GUIDANCE_DUPLICATE
        return replay

    ctx.emit(agent_events.RetrievalStarted(query=query, k=k))

    # Question embedding is cached per turn — repeat calls with the
    # same query reuse it. Different-query calls re-embed.
    vec = _get_or_embed(ctx=ctx, query=query)

    settings = ctx.settings.model_copy(update={"eval_k_packages": k})
    packages, _latency = retrieve_packages(bq=ctx.bq, question_vec=vec, settings=settings)
    candidates: list[dict[str, Any]] = [
        {
            "package_id": p.package_id,
            "title": p.title,
            "summary": p.summary,
            "grain": p.grain,
            "measures": list(p.measures),
            "dimensions": list(p.dimensions),
            "date_range_start": p.date_range_start,
            "date_range_end": p.date_range_end,
            "distance": p.distance,
            # Normalized cosine similarity — the form the prompt (and
            # the weak-retrieval policy) can reason about directly.
            "similarity": round(1 - p.distance, 4),
        }
        for p in packages
    ]
    top_similarity = max((float(c["similarity"]) for c in candidates), default=None)

    # Track known package IDs so search_columns can enforce the
    # whitelist at runtime.
    for c in candidates:
        ctx.state.known_package_ids.add(str(c["package_id"]))

    ctx.emit(agent_events.DatasetsRanked(candidates=candidates, top_similarity=top_similarity))

    # In-band weak/ok verdict: the floor lives in settings, the
    # comparison lives here, and the model only ever reads the verdict.
    weak = top_similarity is None or top_similarity < ctx.settings.agent_search_similarity_floor
    result: dict[str, Any] = {
        "candidates": candidates,
        "top_similarity": top_similarity,
        "retrieval_quality": "weak" if weak else "ok",
    }
    if weak:
        result["guidance"] = _weak_guidance(ctx.state, ctx.settings)
        ctx.state.weak_signal_seen = True
    ctx.state.search_outcomes.append(
        SearchOutcome(
            query=query,
            normalized_query=normalized,
            top_similarity=top_similarity,
            weak=weak,
        )
    )
    ctx.state.search_results[normalized] = dict(result)
    return result


def run_search_columns(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    package_ids = _require_str_list(args, "package_ids")
    if not package_ids:
        raise InvalidToolArgsError("package_ids must be non-empty")
    if len(package_ids) > 10:
        raise InvalidToolArgsError("package_ids must have at most 10 entries")
    query = _require_str(args, "query")
    k = _optional_int(args, "k", default=15, min_=1, max_=30)

    unknown = [p for p in package_ids if p not in ctx.state.known_package_ids]
    if unknown:
        raise InvalidToolArgsError(
            f"invalid_package_id: {unknown!r} not returned by search_datasets in this turn"
        )

    vec = _get_or_embed(ctx=ctx, query=query)
    settings = ctx.settings.model_copy(update={"eval_k_columns": k})
    columns, _latency = retrieve_columns(
        bq=ctx.bq,
        question_vec=vec,
        scoped_packages=list(package_ids),
        settings=settings,
    )
    candidates = [
        {
            "package_id": c.package_id,
            "column_name": c.column_name,
            "semantic_type": c.semantic_type,
            "description": c.description,
            "sample_values": list(c.sample_values),
            "distance": c.distance,
        }
        for c in columns
    ]
    # Cache column semantics for the derivation unit-scale resolver
    # (side effect; keyed by bare column name, best-effort). setdefault
    # keeps the first-seen metadata rather than letting a later, weaker
    # match overwrite it.
    for c in columns:
        ctx.state.column_metadata.setdefault(
            c.column_name,
            {"semantic_type": c.semantic_type, "description": c.description},
        )
    ctx.emit(agent_events.ColumnsRanked(package_ids=list(package_ids), candidates=candidates))
    return {"candidates": candidates}


def run_list_documents(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    package_ids = _require_str_list(args, "package_ids")
    if not package_ids:
        raise InvalidToolArgsError("package_ids must be non-empty")
    if len(package_ids) > 10:
        raise InvalidToolArgsError("package_ids must have at most 10 entries")
    required_columns: list[str] | None = None
    if args.get("required_columns") is not None:
        required_columns = _require_str_list(args, "required_columns")

    unknown = [p for p in package_ids if p not in ctx.state.known_package_ids]
    if unknown:
        raise InvalidToolArgsError(
            f"invalid_package_id: {unknown!r} not returned by search_datasets in this turn"
        )

    # One bounded raw.rows job supplies both the per-doc column key
    # sets and the sample values (keys-query fallback inside).
    documents, read, _latency = retrieve_documents_with_samples(
        bq=ctx.bq, package_ids=list(package_ids), settings=ctx.settings
    )
    payload: list[dict[str, Any]] = []
    for d in documents:
        entry: dict[str, Any] = {
            "document_id": d.document_id,
            "package_id": d.package_id,
            "title": d.title,
            "row_count": d.row_count,
            "resource_last_modified": (
                d.resource_last_modified.isoformat() if d.resource_last_modified is not None else None
            ),
            "columns": list(d.columns),
        }
        samples = read.samples.get(d.document_id)
        if samples:
            entry["column_samples"] = samples
        if generated_header_ratio(d.columns) > ctx.settings.agent_generated_header_ratio:
            entry["quality"] = "low_generated_headers"
            _apply_header_recovery(ctx=ctx, entry=entry, read=read)
        payload.append(entry)
    # Garbage-header docs sort after every clean doc — demoted, not
    # dropped, so their sample values can still rescue them. A doc whose
    # names were recovered is no longer garbage and keeps its place.
    payload.sort(key=lambda e: _is_demoted(e))

    # State tracks every doc listed (including any the filter below
    # excludes) so the run_sql pairing check can still validate a doc
    # the model insists on using.
    for entry in payload:
        doc_id = str(entry["document_id"])
        ctx.state.known_document_ids.add(doc_id)
        cols = entry.get("columns") or []
        ctx.state.doc_columns[doc_id] = [str(c) for c in cols]
        # Provenance metadata for the derivation builder (side effect;
        # no extra query — package/title/row_count are already here).
        pkg = entry.get("package_id")
        if isinstance(pkg, str) and pkg:
            ctx.state.doc_package[doc_id] = pkg
        title = entry.get("title")
        if isinstance(title, str) and title:
            ctx.state.doc_title[doc_id] = title
        rc = entry.get("row_count")
        if isinstance(rc, int):
            ctx.state.doc_row_count[doc_id] = rc
        recovered = entry.get("column_names_recovered")
        if isinstance(recovered, dict) and recovered:
            ctx.state.doc_recovered_names[doc_id] = {str(k): str(v) for k, v in recovered.items()}
        header_row = entry.get("header_row_index")
        if isinstance(header_row, int):
            ctx.state.doc_header_row[doc_id] = header_row

    result: dict[str, Any] = {"documents": payload}
    filtered_out: list[dict[str, Any]] = []
    # `matched_any` separates "you named the columns wrong" from "nothing
    # here resembles what you asked for", which need opposite steers.
    matched_any = True
    if required_columns:
        filtered_out, matched_any = _apply_required_columns(
            result=result, payload=payload, required_columns=required_columns
        )

    # Zero usable docs — nothing listed, every doc quality-demoted, or a
    # column filter where not one requested name resembles anything here
    # — is the same signal as a weak search: guide the model to rethink,
    # under the same reformulation-policy caps.
    docs_listed = result["documents"]
    if not docs_listed or all(_is_demoted(d) for d in docs_listed):
        result["guidance"] = _weak_guidance(
            ctx.state,
            ctx.settings,
            reformulate_text=_GUIDANCE_NO_USABLE_DOCS,
        )
        ctx.state.weak_signal_seen = True
    elif not matched_any:
        result["guidance"] = _weak_guidance(
            ctx.state,
            ctx.settings,
            reformulate_text=_GUIDANCE_NO_COLUMN_MATCH,
        )
        ctx.state.weak_signal_seen = True
    elif result.get("required_columns_unsatisfiable"):
        # Some names did resolve, so the package demonstrably holds
        # related data and the failure is vocabulary. This is the case
        # that must NOT be steered toward reconsidering the package: a
        # turn the user scoped to one dataset then ends in "this dataset
        # does not have that data" with the data in the listing above.
        result["guidance"] = _GUIDANCE_COLUMN_VOCABULARY
    elif result.get("required_columns_inexact"):
        result["guidance"] = _GUIDANCE_COLUMN_INEXACT

    ctx.emit(
        agent_events.DocumentsListed(
            package_ids=list(package_ids),
            documents=result["documents"],
            filtered_out=filtered_out or None,
            required_columns_unsatisfiable=bool(result.get("required_columns_unsatisfiable", False)),
        )
    )
    return result


_QUALITY_DEMOTED = "low_generated_headers"
_QUALITY_RECOVERED = "recovered_headers"


def _apply_required_columns(
    *,
    result: dict[str, Any],
    payload: list[dict[str, Any]],
    required_columns: list[str],
) -> tuple[list[dict[str, Any]], bool]:
    """Narrow the listing to documents that carry `required_columns`.

    Three outcomes, and which one applies turns on how much the match
    assumed:

    - **Every name matched exactly, somewhere.** Filter as before. This
      is the tool's original guarantee — the returned documents are safe
      to inline together for those literal columns — and it still holds
      because it rests on nothing but string equality.

    - **Some name only matched loosely.** Do *not* filter. A loose match
      is an inference about what the model meant, and narrowing a listing
      on an inference is how a turn ends up confidently querying the
      wrong table. Every document is returned, annotated with the real
      names each request maps to, and the model chooses.

    - **Some name matched nothing anywhere.** Return everything with a
      per-name map of where each of the others live, so the answer to
      "which document do I use" is in the payload rather than left as an
      exercise.

    Returns `(filtered_out, matched_any)`. `filtered_out` is empty unless
    the listing was actually narrowed; `matched_any` is False only when
    not one requested name resembles anything here, which the caller
    treats as a weak signal rather than as a vocabulary slip.
    """
    matches: dict[str, dict[str, list[str]]] = {}
    for entry in payload:
        columns = [str(c) for c in entry["columns"]]
        matches[str(entry["document_id"])] = {name: match_columns(name, columns) for name in required_columns}

    unmatched = [name for name in required_columns if not any(m[name] for m in matches.values())]
    if unmatched:
        result["required_columns_unsatisfiable"] = True
        result["unmatched_columns"] = unmatched
        # Where the names that *did* match actually live. Only inexact
        # hits are worth spelling out; an exact hit is already visible in
        # the document's own `columns`.
        availability: dict[str, list[dict[str, Any]]] = {}
        for name in required_columns:
            if name in unmatched:
                availability[name] = []
                continue
            availability[name] = [
                {
                    "document_id": doc_id,
                    "matching_columns": hits,
                }
                for doc_id, m in matches.items()
                if (hits := m[name])
            ]
        result["column_availability"] = availability
        return [], len(unmatched) < len(required_columns)

    def satisfies_exactly(entry: dict[str, Any]) -> bool:
        columns = [str(c) for c in entry["columns"]]
        return all(is_exact(name, columns) for name in required_columns)

    kept = [e for e in payload if satisfies_exactly(e)]
    if not kept:
        # Every name is present somewhere, but no single document carries
        # all of them under the literal names asked for. Narrowing now
        # would be acting on the looser match, so the listing stands and
        # the mapping is handed over instead.
        result["required_columns_inexact"] = True
        result["column_matches"] = {
            doc_id: {name: hits for name, hits in m.items() if hits}
            for doc_id, m in matches.items()
            if any(m.values())
        }
        return [], True

    filtered_out = [
        {
            "document_id": e["document_id"],
            "missing_columns": [
                name for name in required_columns if not is_exact(name, [str(c) for c in e["columns"]])
            ],
        }
        for e in payload
        if not satisfies_exactly(e)
    ]
    result["documents"] = kept
    if filtered_out:
        result["filtered_out"] = filtered_out
    return filtered_out, True


def _is_demoted(entry: dict[str, Any]) -> bool:
    """Whether a listing entry is one the model should be steered away
    from. A document whose column names were recovered is readable with
    an asterisk, not unreadable, so it is not demoted."""
    return entry.get("quality") == _QUALITY_DEMOTED


def _apply_header_recovery(*, ctx: ToolContext, entry: dict[str, Any], read: DocumentRead) -> None:
    """Try to name a demoted document's positional columns, in place.

    `columns` is deliberately left alone. It stays the single source of
    truth for what the stored row contains, and SQL keeps addressing the
    positional keys; recovery is an interpretation layered on top. If
    the payload renamed columns in place, every consumer would need to
    know which of the two it was holding.

    On a decline the entry is indistinguishable from today's.
    """
    if not ctx.settings.agent_header_recovery:
        return
    rows = read.header_rows.get(str(entry["document_id"]))
    if not rows:
        return
    generated = [c for c in entry["columns"] if GENERATED_COL_RE.fullmatch(str(c))]
    recovery = detect_header(
        rows,
        generated,
        scan_rows=ctx.settings.agent_header_scan_rows,
        min_density=ctx.settings.agent_header_min_density,
    )
    if recovery is None:
        return
    entry["column_names_recovered"] = dict(recovery.names)
    entry["header_row_index"] = recovery.header_row_index
    entry["quality"] = _QUALITY_RECOVERED


def run_sample_rows(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    package_id = _require_str(args, "package_id")
    n = _optional_int(args, "n", default=5, min_=1, max_=10)

    project_id = ctx.settings.gcp_project_id
    if not project_id:
        raise InvalidToolArgsError("sample_rows requires WHENRICH_GCP_PROJECT_ID to be set")

    # `row` is a native JSON object; the SDK returns it to Python as a
    # dict, so the model can reference keys verbatim.
    sql = _SAMPLE_ROWS_SQL.format(
        project_id=project_id,
        dataset=ctx.settings.bq_dataset_raw,
        rows_table=ctx.settings.bq_rows_table,
        documents_table=ctx.settings.bq_documents_table,
    )
    params = [
        bigquery.ScalarQueryParameter("pkg", "STRING", package_id),
        bigquery.ScalarQueryParameter("n", "INT64", n),
    ]
    rows = [dict(r) for r in ctx.bq.query_rows(sql, params=params)]
    normalized = [_jsonable(r) for r in rows]
    ctx.emit(agent_events.SampleRows(package_id=package_id, rows=normalized))
    return {"package_id": package_id, "rows": normalized}


def run_run_sql(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    sql = _require_str(args, "sql")
    rationale = _require_str(args, "rationale")

    ctx.emit(agent_events.SqlGenerated(sql=sql, rationale=rationale))

    # Per-turn SQL-execution budget. Guard-rejected calls do not count;
    # this check runs against successful executions only, so an
    # over-budget attempt short-circuits before touching BQ.
    if ctx.state.sql_execution_count >= ctx.settings.agent_max_sql_executions:
        return {
            "status": "budget_exceeded",
            "cap": ctx.settings.agent_max_sql_executions,
            "message": (
                "Per-turn SQL execution budget exhausted. Reconsider "
                "your approach before requesting another run_sql."
            ),
        }

    # Deterministic server-side fixes the prompt used to beg for. The
    # rewritten SQL is what gets pairing-checked, guarded, executed,
    # and shown on the evidence rail; the `normalizations` field in the
    # tool result teaches the model the corrected form.
    sql, normalizations = normalize_sql(sql, settings=ctx.settings)

    def _result(payload: dict[str, Any]) -> dict[str, Any]:
        if normalizations:
            payload["normalizations"] = normalizations
        return payload

    # Recovered column names → the positional keys the stored rows
    # actually hold, and the preamble rows out of the row set. Both
    # happen before the pairing check and the guard: a JSONPath to a
    # key that does not exist returns NULL rather than failing, so a
    # missed translation would pass the dry run and produce a silently
    # all-NULL aggregate. With recovery off there is nothing on state
    # and this is a no-op by construction.
    alias = apply_recovered_names(
        sql,
        recovered_names=ctx.state.doc_recovered_names,
        header_rows=ctx.state.doc_header_row,
        doc_columns=ctx.state.doc_columns,
    )
    if alias.conflicts:
        # Two inlined documents give the same recovered name different
        # columns. Picking one would be a wrong number with nothing
        # saying so; refusing makes the model narrow its scope.
        detail = "; ".join(
            f"'{c.name}' means "
            + ", ".join(f"{key} in document {doc}" for doc, key in sorted(c.keys_by_document.items()))
            for c in alias.conflicts
        )
        short_reason = (
            f"recovered_name_conflict: {len(alias.conflicts)} recovered "
            "column name(s) resolve differently across the inlined documents"
        )
        ctx.emit(
            agent_events.SqlGuarded(
                accepted=False,
                reason=short_reason,
                sql_final=sql,
                dry_run_bytes=None,
            )
        )
        return _result(
            {
                "status": "recovered_name_conflict",
                "reason": short_reason,
                "message": (
                    "These column names were recovered from each document's "
                    "own header row, and they do not agree: "
                    f"{detail}. Query one document at a time, or use the "
                    "positional `__col_N` key you want explicitly."
                ),
                "conflicts": [
                    {"name": c.name, "documents": dict(c.keys_by_document)} for c in alias.conflicts
                ],
            }
        )
    sql = alias.sql
    if alias.translated:
        normalizations["recovered_names_resolved"] = dict(alias.translated)
    if alias.preamble_excluded:
        normalizations["preamble_rows_excluded"] = dict(alias.preamble_excluded)

    # Unknown-document check, before the pairing check: an invented id
    # has no columns to pair against, so the pairing check would skip it
    # and the query would run against nothing.
    unknown_docs, unknown_msg = check_document_ids_known(sql=sql, state=ctx.state)
    if unknown_docs:
        short_reason = (
            f"unknown_document_id: {len(unknown_docs)} document id(s) "
            "not returned by list_documents this turn"
        )
        ctx.emit(
            agent_events.SqlGuarded(
                accepted=False,
                reason=short_reason,
                sql_final=sql,
                dry_run_bytes=None,
            )
        )
        return _result(
            {
                "status": "unknown_document_id",
                "reason": short_reason,
                "message": unknown_msg,
                "unknown_document_ids": unknown_docs,
            }
        )

    # Doc/column pairing check. If every JSON_VALUE(..., '$.<col>')
    # reference doesn't line up with the `columns` list of every doc in
    # the WHERE IN, refuse before hitting the SQL guard so the model
    # gets a targeted error telling it which column is missing from
    # which doc — rather than a silent all-NULL result post-execution.
    violations, pairing_msg = check_doc_column_pairing(sql=sql, state=ctx.state)
    if violations:
        short_reason = (
            f"doc_column_pairing_violation: {len(violations)} column(s) "
            f"referenced not in the inlined document(s)"
        )
        ctx.emit(
            agent_events.SqlGuarded(
                accepted=False,
                reason=short_reason,
                sql_final=sql,
                dry_run_bytes=None,
            )
        )
        return _result(
            {
                "status": "column_not_in_doc",
                "reason": short_reason,
                "message": pairing_msg,
                "violations": violations,
            }
        )

    guard_result = guard(sql=sql, bq=ctx.bq, settings=ctx.settings)
    ctx.emit(
        agent_events.SqlGuarded(
            accepted=guard_result.accepted,
            reason=guard_result.reason,
            sql_final=guard_result.sql_final,
            dry_run_bytes=guard_result.dry_run_bytes,
        )
    )
    if not guard_result.accepted:
        # Guard rejections come back to the model as tool results so it
        # can correct hallucinated identifiers and retry. Cost is one
        # dry-run.
        return _result(
            {
                "status": "guard_rejected",
                "reason": guard_result.reason,
                "sql_final": guard_result.sql_final,
            }
        )

    execution = execute_sql(sql=guard_result.sql_final, bq=ctx.bq, settings=ctx.settings)
    ctx.state.sql_execution_count += 1

    normalized_rows = [_jsonable(r) for r in execution.rows]
    aggregate_columns = _scalar_aggregate_columns(guard_result.sql_final)
    null_ratio_warning = compute_null_ratio_warning(
        sql=guard_result.sql_final,
        rows=normalized_rows,
        settings=ctx.settings,
        aggregate_columns=aggregate_columns,
    )
    aggregate_null_note = compute_aggregate_null_note(
        rows=normalized_rows, aggregate_columns=aggregate_columns
    )
    sample_for_model = normalized_rows[:20]
    call_id = uuid.uuid4().hex
    ctx.emit(
        agent_events.SqlExecuted(
            row_count=execution.row_count,
            bytes_billed=execution.bytes_billed,
            elapsed_ms=execution.elapsed_ms,
            sample_rows=normalized_rows[:3],
            null_ratio_warning=null_ratio_warning,
        )
    )
    ctx.emit(agent_events.Rows(sql_call_id=call_id, rows=normalized_rows, is_last=True))
    if execution.timed_out or execution.error:
        return _result(
            {
                "status": "execution_error",
                "reason": execution.error or "timed_out",
                "row_count": 0,
                "bytes_billed": execution.bytes_billed,
                "elapsed_ms": execution.elapsed_ms,
            }
        )
    payload: dict[str, Any] = {
        "status": "ok",
        "row_count": execution.row_count,
        "bytes_billed": execution.bytes_billed,
        "elapsed_ms": execution.elapsed_ms,
        "rows": sample_for_model,
        "truncated": execution.row_count > len(sample_for_model),
    }
    if null_ratio_warning is not None:
        payload["null_ratio_warning"] = null_ratio_warning
    if aggregate_null_note is not None:
        payload["aggregate_null_note"] = aggregate_null_note
    return _result(payload)


def run_describe_corpus(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    project_id = ctx.settings.gcp_project_id
    if not project_id:
        raise InvalidToolArgsError("describe_corpus requires WHENRICH_GCP_PROJECT_ID to be set")
    ttl = ctx.settings.agent_snapshot_refresh_seconds
    with _CORPUS_STATS_LOCK:
        cached = _CORPUS_STATS_CACHE.get(project_id)
        if cached is not None and time.monotonic() - cached[0] < ttl:
            return dict(cached[1])
    stats = _fetch_corpus_stats(ctx=ctx, project_id=project_id)
    with _CORPUS_STATS_LOCK:
        _CORPUS_STATS_CACHE[project_id] = (time.monotonic(), stats)
    return dict(stats)


_CORPUS_DESCRIPTION = "Canadian federal open-data CSVs from open.canada.ca, loaded into a BigQuery warehouse."

# In-process TTL cache, keyed by project id. Corpus stats change on
# warehouse loads, not per turn; repeated calls within the snapshot
# refresh window are free.
_CORPUS_STATS_LOCK = threading.Lock()
_CORPUS_STATS_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def reset_corpus_stats_cache() -> None:
    """Test seam — clears the in-process describe_corpus cache."""
    with _CORPUS_STATS_LOCK:
        _CORPUS_STATS_CACHE.clear()


def _fetch_corpus_stats(*, ctx: ToolContext, project_id: str) -> dict[str, Any]:
    s = ctx.settings
    # Row count comes from table metadata — free, no bytes scanned.
    # `raw.rows` is never queried here.
    rows_total = ctx.bq.table_num_rows(f"{project_id}.{s.bq_dataset_raw}.{s.bq_rows_table}")
    sql = _CORPUS_STATS_SQL.format(
        project_id=project_id,
        semantic_dataset=s.bq_dataset_semantic,
        datasets_table=s.bq_datasets_table,
        raw_dataset=s.bq_dataset_raw,
        documents_table=s.bq_documents_table,
    )
    rows = list(ctx.bq.query_rows(sql))
    row = rows[0] if rows else {}
    latest = row.get("latest_load_at")
    if isinstance(latest, datetime):
        latest = latest.isoformat()
    return {
        "packages": int(row.get("packages") or 0),
        "documents_loaded": int(row.get("documents_loaded") or 0),
        "rows_total": rows_total,
        "latest_load_at": str(latest) if latest is not None else None,
        "corpus_description": _CORPUS_DESCRIPTION,
    }


# COUNTs over the small metadata tables only. Freshness comes from
# `raw.documents.load_attempted_at` — the warehouse's actual load
# timestamp; the semantic tables only carry `generated_at` (enrichment
# time), and `raw.rows.loaded_at` would mean scanning the big table.
_CORPUS_STATS_SQL = """
SELECT
  (SELECT COUNT(*)
   FROM `{project_id}.{semantic_dataset}.{datasets_table}`) AS packages,
  (SELECT COUNT(*)
   FROM `{project_id}.{raw_dataset}.{documents_table}`
   WHERE load_status = 'loaded') AS documents_loaded,
  (SELECT CAST(MAX(load_attempted_at) AS STRING)
   FROM `{project_id}.{raw_dataset}.{documents_table}`
   WHERE load_status = 'loaded') AS latest_load_at
""".strip()


# ── StatCan live tools ──

_STATCAN_LOCK = threading.Lock()
_STATCAN_DEFAULT: StatCanClient | None = None


def _statcan(ctx: ToolContext) -> StatCanClient:
    global _STATCAN_DEFAULT
    if ctx.statcan is not None:
        return ctx.statcan
    with _STATCAN_LOCK:
        if _STATCAN_DEFAULT is None:
            _STATCAN_DEFAULT = RealStatCanClient()
        return _STATCAN_DEFAULT


def _statcan_error(exc: Exception) -> dict[str, Any]:
    return {
        "status": "source_error",
        "reason": "statcan_unavailable",
        "message": (
            f"Statistics Canada did not answer ({exc}). Say the live "
            "StatCan source was unreachable; do not guess values."
        ),
    }


def _codes_or_none(client: StatCanClient) -> dict[str, Any] | None:
    try:
        return client.code_sets()
    except StatCanError as exc:
        # Units degrade to raw codes; the values themselves are intact.
        _LOG.warning("statcan_code_sets_failed", error=str(exc))
        return None


def run_search_statcan_tables(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    query = _require_str(args, "query")
    k = _optional_int(args, "k", default=8, min_=1, max_=15)
    try:
        cubes = _statcan(ctx).list_cubes()
    except StatCanError as exc:
        return _statcan_error(exc)
    lexical = statcan_tools.lexical_ranked(cubes, query)
    how = "keywords + meaning"
    try:
        vector = statcan_tools.vector_ranked(
            ctx.bq, ctx.openai_client.embed, str(ctx.settings.gcp_project_id or "maplequery"), query
        )
    except Exception as exc:  # index or embedding unavailable: keywords alone, said so
        _LOG.warning("statcan_vector_search_failed", error=str(exc)[:200])
        vector, how = [], "keywords only; meaning search unavailable"
    candidates = statcan_tools.fuse(cubes, lexical, vector, k=k)
    ctx.emit(agent_events.SourceSearch(source="statcan", query=query, candidates=candidates))
    payload: dict[str, Any] = {"status": "ok", "candidates": candidates}
    coverage.attach(payload, statcan_tools.search_coverage(query, len(candidates), how=how))
    if not candidates:
        payload["guidance"] = (
            "No StatCan table titles matched. Retry once with StatCan "
            "vocabulary (e.g. 'consumer price index', 'gross domestic "
            "product', 'components of demographic growth')."
        )
    return payload


def _attach_alternatives(
    client: StatCanClient,
    pid: int,
    meta: dict[str, Any],
    series_out: list[dict[str, Any]],
) -> None:
    """For a series StatCan does not publish, find the one-member-away
    combinations it does, so the model's retry is a pick, not a guess."""
    for entry in series_out:
        if not entry.get("missing"):
            continue
        coord = str(entry.get("coordinate") or "")
        try:
            wanted = [int(x) for x in coord.split(".")]
        except ValueError:
            continue
        width = len(meta.get("dimension") or [])
        candidates = statcan_tools.neighbour_series(meta, wanted[:width])
        if not candidates:
            continue
        try:
            coords, labels = statcan_tools.build_coordinates_unchecked(meta, candidates)
            found = client.series_latest_n(pid, coords, 1)
        except StatCanError:
            continue
        entry["published_alternatives"] = [
            {"series": [int(x) for x in c.split(".")[:width]], "label": label}
            for c, label, obj in zip(coords, labels, found, strict=True)
            if not obj.get("missing") and obj.get("vectorDataPoint")
        ][:10]


def run_describe_statcan_table(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    try:
        pid = statcan_tools.parse_product_id(args.get("product_id"))
    except ValueError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    member_filter = args.get("member_filter")
    if member_filter is not None and not isinstance(member_filter, str):
        raise InvalidToolArgsError("member_filter must be a string")
    client = _statcan(ctx)
    try:
        meta = client.cube_metadata(pid)
    except StatCanError as exc:
        return _statcan_error(exc)
    out = statcan_tools.describe_table(meta, _codes_or_none(client), member_filter=member_filter)
    ctx.state.statcan_tables[out["table_id"]] = str(out.get("title") or "")
    return coverage.attach({"status": "ok", **out}, statcan_tools.describe_coverage(meta))


def run_get_statcan_data(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    try:
        pid = statcan_tools.parse_product_id(args.get("product_id"))
    except ValueError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    series = args.get("series")
    if not isinstance(series, list) or not all(
        isinstance(s, list) and all(isinstance(m, int) for m in s) for s in series
    ):
        raise InvalidToolArgsError("series must be a list of integer lists")
    start = args.get("start_period")
    end = args.get("end_period")
    for key, val in (("start_period", start), ("end_period", end)):
        if val is not None and not isinstance(val, str):
            raise InvalidToolArgsError(f"{key} must be a string")
    latest_n = _optional_int(args, "latest_n", default=0, min_=0, max_=1000)
    client = _statcan(ctx)
    try:
        meta = client.cube_metadata(pid)
    except StatCanError as exc:
        return _statcan_error(exc)
    try:
        coords, labels = statcan_tools.build_coordinates(meta, series)
        freq = int(meta.get("frequencyCode") or 0)
        n = statcan_tools.latest_n_for(freq, start, latest_n or None)
        # In latest-N mode, over-fetch so unpublished trailing periods
        # (StatCan's "..") can be skipped and N real values still come back.
        keep_last = None if start else n
        if not start:
            n = min(statcan_tools.MAX_LATEST_N, n + 12)
    except ValueError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    try:
        objects = client.series_latest_n(pid, coords, n)
    except StatCanError as exc:
        return _statcan_error(exc)
    series_out, rows = statcan_tools.shape_series(
        objects,
        labels,
        frequency_code=freq,
        codes=_codes_or_none(client),
        start_period=start,
        end_period=end,
        keep_last=keep_last,
    )
    _attach_alternatives(client, pid, meta, series_out)
    tid = statcan_tools.table_id(pid)
    title = str(meta.get("cubeTitleEn") or "")
    url = statcan_tools.table_url(pid)
    ctx.state.statcan_tables[tid] = title
    request = {
        "product_id": pid,
        "coordinates": coords,
        "start_period": start,
        "end_period": end,
        "latest_n": n,
    }
    ctx.emit(
        agent_events.SourceData(
            source="statcan",
            table_id=tid,
            title=title,
            url=url,
            request=request,
            row_count=len(rows),
            rows=rows[:500],
        )
    )
    payload: dict[str, Any] = {
        "status": "ok",
        "table_id": tid,
        "title": title,
        "url": url,
        "series": series_out,
        "row_count": len(rows),
        "cite_as": f"[{title} ({tid})]({url})",
    }
    if not rows:
        payload["guidance"] = (
            "No values in that window. Check the table's date range "
            "(describe_statcan_table) or widen start_period."
        )
    return coverage.attach(payload, statcan_tools.data_coverage(meta, series_out, rows))


# ── open.canada.ca live tools ──

_OPENCANADA_DEFAULT: OpenCanadaClient | None = None


def _opencanada(ctx: ToolContext) -> OpenCanadaClient:
    global _OPENCANADA_DEFAULT
    if ctx.opencanada is not None:
        return ctx.opencanada
    with _STATCAN_LOCK:
        if _OPENCANADA_DEFAULT is None:
            _OPENCANADA_DEFAULT = RealOpenCanadaClient()
        return _OPENCANADA_DEFAULT


def _opencanada_error(exc: Exception) -> dict[str, Any]:
    return {
        "status": "source_error",
        "reason": "opencanada_error",
        "message": (
            f"open.canada.ca refused or failed the request: {exc}. Fix the "
            "argument it names, or say the source was unavailable; do not "
            "guess values."
        ),
    }


def run_search_open_canada(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    query = _require_str(args, "query")
    k = _optional_int(args, "k", default=6, min_=1, max_=10)
    try:
        packages = opencanada_tools.search_packages(_opencanada(ctx), query, k=k)
    except OpenCanadaError as exc:
        return _opencanada_error(exc)
    ctx.emit(
        agent_events.SourceSearch(
            source="open.canada.ca",
            query=query,
            candidates=[
                {
                    "title": p["title"],
                    "url": p["url"],
                    "table_id": p.get("organization") or "",
                    "frequency": "queryable" if p["queryable"] else "files only",
                }
                for p in packages
            ],
        )
    )
    return coverage.attach(
        {"status": "ok", "packages": packages}, opencanada_tools.search_coverage(query, packages)
    )


def run_describe_open_canada_table(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    resource_id = _require_str(args, "resource_id")
    try:
        out = opencanada_tools.describe_resource(_opencanada(ctx), resource_id)
    except OpenCanadaError as exc:
        return _opencanada_error(exc)
    ctx.state.opencanada_tables[resource_id] = str(out.get("title") or "")
    return {"status": "ok", **out}


def run_query_open_canada(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    resource_id = _require_str(args, "resource_id")
    client = _opencanada(ctx)

    def _obj(key: str) -> dict[str, Any] | None:
        val = args.get(key)
        if val is not None and not isinstance(val, dict):
            raise InvalidToolArgsError(f"{key} must be an object")
        return val

    def _strs(key: str) -> list[str] | None:
        val = args.get(key)
        if val is not None and (not isinstance(val, list) or not all(isinstance(v, str) for v in val)):
            raise InvalidToolArgsError(f"{key} must be a list of strings")
        return val

    where = args.get("where")
    if where is not None and not isinstance(where, list):
        raise InvalidToolArgsError("where must be a list")
    limit = _optional_int(args, "limit", default=20, min_=1, max_=50)
    sort = args.get("sort")
    try:
        out = opencanada_tools.run_query(
            client,
            resource_id=resource_id,
            filters=_obj("filters"),
            text=_obj("text"),
            where=where,
            fields=_strs("fields"),
            group_by=_strs("group_by"),
            sum_columns=_strs("sum_columns"),
            dedupe=_obj("dedupe"),
            sort=sort if isinstance(sort, str) else None,
            limit=limit,
            country=_obj("country"),
        )
        meta = opencanada_tools._resource_meta(client, resource_id)
    except opencanada_tools.QueryArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except OpenCanadaError as exc:
        return _opencanada_error(exc)
    if out.get("status") != "ok":
        return out
    title, url = meta["title"], meta["url"]
    ctx.state.opencanada_tables[resource_id] = title
    rows = out.get("groups") if "groups" in out else out.get("rows")
    request = {
        k: args.get(k)
        for k in ("country", "filters", "text", "where", "group_by", "sum_columns", "dedupe", "sort")
        if args.get(k)
    }
    ctx.emit(
        agent_events.SourceData(
            source="open.canada.ca",
            table_id=resource_id,
            title=title,
            url=url,
            request=request,
            row_count=len(rows or []),
            rows=list(rows or [])[:500],
        )
    )
    out["title"] = title
    out["url"] = url
    out["cite_as"] = f"[{title} (open.canada.ca)]({url})"
    opencanada_tools.attach_query_coverage(out, title=title, url=url, as_of=meta.get("as_of", ""))
    return out


def run_calculate(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    exprs = args.get("expressions")
    if not isinstance(exprs, dict) or not exprs:
        raise InvalidToolArgsError("expressions must be a non-empty object of label -> expression")
    if len(exprs) > 30:
        raise InvalidToolArgsError("at most 30 expressions per call")
    results: dict[str, Any] = {}
    items: list[dict[str, Any]] = []
    for label, expr in exprs.items():
        try:
            value = round(calculator.evaluate(str(expr)), 6)
            results[str(label)] = value
            items.append({"label": str(label), "expression": str(expr), "value": value})
        except calculator.CalcError as exc:
            results[str(label)] = {"error": str(exc)}
            items.append({"label": str(label), "expression": str(expr), "value": None})
    ctx.emit(agent_events.Calculation(items=items))
    return {"status": "ok", "results": results}


# ── Parliament live tools ──

_PARLIAMENT_DEFAULT: ParliamentClient | None = None

_PARLIAMENT_LABELS = {
    "find_politician": "Members of Parliament",
    "parliament_votes": "House of Commons recorded votes",
    "find_bills": "Bills before Parliament",
    "politician_speeches": "House of Commons debates (Hansard)",
}


def _parliament(ctx: ToolContext) -> ParliamentClient:
    global _PARLIAMENT_DEFAULT
    if ctx.parliament is not None:
        return ctx.parliament
    with _STATCAN_LOCK:
        if _PARLIAMENT_DEFAULT is None:
            _PARLIAMENT_DEFAULT = RealParliamentClient()
        return _PARLIAMENT_DEFAULT


def _parliament_result(
    ctx: ToolContext, tool: str, args: dict[str, Any], rows: list[dict[str, Any]], **extra: Any
) -> dict[str, Any]:
    label = _PARLIAMENT_LABELS[tool]
    for r in rows:
        url = r.get("url")
        if isinstance(url, str):
            ctx.state.parliament_refs[url] = str(
                r.get("name") or r.get("description") or r.get("topic") or label
            )
    ctx.emit(
        agent_events.SourceData(
            source="parliament",
            table_id=tool,
            title=label,
            url="https://www.parl.ca/legisinfo/en" if tool == "find_bills" else "https://www.ourcommons.ca",
            request={k: v for k, v in args.items() if v not in (None, "")},
            row_count=len(rows),
            rows=[{k: v for k, v in r.items() if k != "url"} for r in rows][:200],
        )
    )
    return {
        "status": "ok",
        "row_count": len(rows),
        "rows": rows,
        "cite_as": (
            "link each record's `url`, e.g. "
            "[vote 45-1/250](https://www.ourcommons.ca/members/en/votes/45/1/250)"
        ),
        **extra,
    }


def _parliament_error(exc: Exception) -> dict[str, Any]:
    return {
        "status": "source_error",
        "reason": "parliament_unavailable",
        "message": f"ourcommons.ca / LEGISinfo did not answer ({exc}). Say so; do not guess the record.",
    }


def _opt_str(args: dict[str, Any], key: str) -> str | None:
    val = args.get(key)
    if val is not None and not isinstance(val, str):
        raise InvalidToolArgsError(f"{key} must be a string")
    return val or None


def run_find_politician(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    query = _require_str(args, "query")
    include_former = bool(args.get("include_former"))
    try:
        rows = parliament_tools.find_politician(_parliament(ctx), query, include_former=include_former)
    except parliament_tools.ParliamentArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except ParliamentError as exc:
        return _parliament_error(exc)
    return _parliament_result(ctx, "find_politician", args, rows)


def run_parliament_votes(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    limit = _optional_int(args, "limit", default=15, min_=1, max_=50)
    try:
        rows = parliament_tools.parliament_votes(
            _parliament(ctx),
            politician=_opt_str(args, "politician"),
            bill=_opt_str(args, "bill"),
            session=_opt_str(args, "session"),
            limit=limit,
        )
    except parliament_tools.ParliamentArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except ParliamentError as exc:
        return _parliament_error(exc)
    return _parliament_result(ctx, "parliament_votes", args, rows)


def run_find_bills(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    query = _require_str(args, "query")
    try:
        rows = parliament_tools.find_bills(_parliament(ctx), query, session=_opt_str(args, "session"))
    except parliament_tools.ParliamentArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except ParliamentError as exc:
        return _parliament_error(exc)
    return _parliament_result(ctx, "find_bills", args, rows)


def run_politician_speeches(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    limit = _optional_int(args, "limit", default=8, min_=1, max_=15)
    try:
        rows, scanned = parliament_tools.politician_speeches(
            _parliament(ctx),
            politician=_require_str(args, "politician"),
            query=_opt_str(args, "query"),
            since=_opt_str(args, "since"),
            limit=limit,
        )
    except parliament_tools.ParliamentArgsError as exc:
        raise InvalidToolArgsError(str(exc)) from exc
    except ParliamentError as exc:
        return _parliament_error(exc)
    return _parliament_result(ctx, "politician_speeches", args, rows, speeches_scanned=scanned)


# ── person_record (curated, flag-gated) ──

_PERSON_SQL = """
SELECT person_id, name, current_mp, first_term_start, last_term_end,
       openparliament_url
FROM `{ds}.people` WHERE person_id = @pid
""".strip()

_TERMS_SQL = """
SELECT start_date, end_date, party, riding_name, province
FROM `{ds}.person_terms` WHERE person_id = @pid ORDER BY start_date
""".strip()

_RETURNS_SQL = """
SELECT political_entity, electoral_event, financial_report, report_date,
       recipient_party, contributor_type,
       SUM(contribution_count) AS contributions,
       SUM(monetary_total) AS monetary,
       SUM(non_monetary_total) AS non_monetary
FROM `{ds}.person_contributions`
WHERE person_id = @pid AND status = 'linked'
  AND (@since IS NULL OR report_date >= @since)
GROUP BY political_entity, electoral_event, financial_report, report_date,
         recipient_party, contributor_type
ORDER BY report_date, financial_report, monetary DESC
LIMIT 200
""".strip()

_ORGS_SQL = """
SELECT contributor_name, contributor_type, financial_report, report_date,
       SUM(monetary_total) AS monetary
FROM `{ds}.person_contributions`
WHERE person_id = @pid AND status = 'linked'
  AND contributor_name IS NOT NULL
  AND (@since IS NULL OR report_date >= @since)
GROUP BY contributor_name, contributor_type, financial_report, report_date
ORDER BY monetary DESC
LIMIT 10
""".strip()

_EXPENSES_SQL = """
WITH mine AS (
  SELECT fiscal_year, quarter,
         SUM(salaries) AS salaries, SUM(travel) AS travel,
         SUM(hospitality) AS hospitality, SUM(contracts) AS contracts
  FROM `{ds}.person_expenses`
  WHERE person_id = @pid AND status = 'linked'
    AND (@since IS NULL OR period_start >= @since)
  GROUP BY fiscal_year, quarter
), peers AS (
  SELECT fiscal_year, quarter,
         APPROX_QUANTILES(travel, 2)[OFFSET(1)] AS median_travel,
         APPROX_QUANTILES(hospitality, 2)[OFFSET(1)] AS median_hospitality,
         APPROX_QUANTILES(contracts, 2)[OFFSET(1)] AS median_contracts,
         APPROX_QUANTILES(salaries, 2)[OFFSET(1)] AS median_salaries
  FROM `{ds}.person_expenses`
  WHERE status = 'linked'
  GROUP BY fiscal_year, quarter
)
SELECT * FROM mine JOIN peers USING (fiscal_year, quarter)
ORDER BY fiscal_year, quarter
LIMIT 40
""".strip()

_AMBIGUOUS_SQL = """
SELECT COUNT(*) AS n FROM `{ds}.person_contributions`
WHERE status = 'ambiguous' AND @pid IN UNNEST(candidates)
""".strip()


def run_person_record(*, ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    if not ctx.settings.agent_people_enabled:
        raise InvalidToolArgsError("person_record is not enabled")
    slug = _require_str(args, "politician")
    if not re.fullmatch(r"[a-z0-9-]+", slug):
        raise InvalidToolArgsError("politician must be a slug from find_politician")
    since = _opt_str(args, "since")
    since_date = None
    if since:
        try:
            since_date = datetime.fromisoformat(since).date()
        except ValueError as exc:
            raise InvalidToolArgsError("since must be an ISO date") from exc
    pid = f"op:{slug}"
    ds = f"{ctx.settings.gcp_project_id}.{ctx.settings.bq_dataset_curated}"
    pid_param = bigquery.ScalarQueryParameter("pid", "STRING", pid)
    since_param = bigquery.ScalarQueryParameter("since", "DATE", since_date)
    try:
        person = list(ctx.bq.query_rows(_PERSON_SQL.format(ds=ds), params=[pid_param]))
        terms = list(ctx.bq.query_rows(_TERMS_SQL.format(ds=ds), params=[pid_param]))
        returns = list(ctx.bq.query_rows(_RETURNS_SQL.format(ds=ds), params=[pid_param, since_param]))
        orgs = list(ctx.bq.query_rows(_ORGS_SQL.format(ds=ds), params=[pid_param, since_param]))
        ambiguous = list(ctx.bq.query_rows(_AMBIGUOUS_SQL.format(ds=ds), params=[pid_param]))
        expenses = list(ctx.bq.query_rows(_EXPENSES_SQL.format(ds=ds), params=[pid_param, since_param]))
    except Exception as exc:  # the curated tables may not be built yet
        return {
            "status": "source_error",
            "reason": "curated_unavailable",
            "message": (f"The linked record could not be read ({exc}). Say so; do not guess."),
        }
    if not person:
        return {
            "status": "ok",
            "row_count": 0,
            "message": f"No curated record for {pid}.",
        }
    rows = [_jsonable(r) for r in returns]
    ctx.emit(
        agent_events.SourceData(
            source="curated",
            table_id="person_contributions",
            title=(f"Elections Canada contributions linked to {person[0].get('name')}"),
            url=str(person[0].get("openparliament_url") or ""),
            request={"politician": slug, **({"since": since} if since else {})},
            row_count=len(rows),
            rows=rows[:200],
        )
    )
    return {
        "status": "ok",
        "row_count": len(rows) + len(terms) + len(expenses),
        "person": _jsonable(person[0]),
        "terms": [_jsonable(t) for t in terms],
        "contributions_by_return": rows,
        "largest_organization_contributors": [_jsonable(o) for o in orgs],
        "office_expenses_by_quarter": [_jsonable(e) for e in expenses],
        "ambiguous_records_naming_them": int((ambiguous[0] if ambiguous else {}).get("n") or 0),
        "notes": (
            "Totals are per return as filed with Elections Canada. A "
            "leadership campaign's weekly reports overlap its final "
            "return: report them separately, never summed. Individual "
            "donors are aggregated (count and province only). Riding is "
            "context. Office expenses are per fiscal quarter as published "
            "by the House of Commons; compare with the same quarter's "
            "median, not across quarters, and note that ridings differ "
            "(distance from Ottawa drives travel)."
        ),
        "cite_as": (
            "[Elections Canada contributions]"
            "(https://www.elections.ca/content.aspx?section=fin&dir=oth"
            "&document=index&lang=e)"
        ),
    }


_IMPLS: dict[str, Callable[..., dict[str, Any]]] = {
    "person_record": run_person_record,
    "find_politician": run_find_politician,
    "parliament_votes": run_parliament_votes,
    "find_bills": run_find_bills,
    "politician_speeches": run_politician_speeches,
    "calculate": run_calculate,
    "search_open_canada": run_search_open_canada,
    "describe_open_canada_table": run_describe_open_canada_table,
    "query_open_canada": run_query_open_canada,
    "search_statcan_tables": run_search_statcan_tables,
    "describe_statcan_table": run_describe_statcan_table,
    "get_statcan_data": run_get_statcan_data,
    "search_datasets": run_search_datasets,
    "search_columns": run_search_columns,
    "list_documents": run_list_documents,
    "sample_rows": run_sample_rows,
    "run_sql": run_run_sql,
    "describe_corpus": run_describe_corpus,
}


# ── Registry ──
#
# Every tool the research model can call is a `tool_registry.ToolSpec`.
# The built-ins below register from the frozen schema dicts above; other
# modules register with one line at the bottom of this file.

_SOURCE_LABELS: dict[str, str] = {
    "search_datasets": "warehouse",
    "search_columns": "warehouse",
    "list_documents": "warehouse",
    "sample_rows": "warehouse",
    "run_sql": "warehouse",
    "describe_corpus": "warehouse",
    "search_statcan_tables": "statcan",
    "describe_statcan_table": "statcan",
    "get_statcan_data": "statcan",
    "search_open_canada": "open.canada.ca",
    "describe_open_canada_table": "open.canada.ca",
    "query_open_canada": "open.canada.ca",
    "calculate": "calculator",
    "find_politician": "parliament",
    "parliament_votes": "parliament",
    "find_bills": "parliament",
    "politician_speeches": "parliament",
    "person_record": "curated",
}

# Warehouse (raw.rows) SQL tools: off the default toolset, behind
# `agent_warehouse_tools_enabled` (decision b of the 2026-12 overhaul).
WAREHOUSE_TOOLS: frozenset[str] = frozenset(
    {"search_datasets", "search_columns", "list_documents", "sample_rows", "run_sql", "describe_corpus"}
)


def _warehouse_enabled(settings: Settings) -> bool:
    return bool(getattr(settings, "agent_warehouse_tools_enabled", False))


def _people_enabled(settings: Settings) -> bool:
    return bool(settings.agent_people_enabled)


def _register_builtins() -> None:
    schemas = {t["function"]["name"]: t["function"] for t in tool_schemas()}
    schemas["person_record"] = _PERSON_RECORD
    for name, schema in schemas.items():
        enabled: Callable[[Settings], bool] | None = None
        if name in WAREHOUSE_TOOLS:
            enabled = _warehouse_enabled
        elif name == "person_record":
            enabled = _people_enabled
        tool_registry.register(
            tool_registry.ToolSpec(
                name=name,
                description=str(schema["description"]),
                parameters=dict(schema["parameters"]),
                impl=_IMPLS[name],
                enabled=enabled,
                source=_SOURCE_LABELS.get(name, ""),
            ),
            replace=True,
        )


_register_builtins()
tool_registry.register(facts_tools.QUERY_FEDERAL_SPENDING_SPEC, replace=True)


def responses_tool_schemas(settings: Settings | None) -> list[dict[str, Any]]:
    """Every enabled tool as a Responses API function tool."""
    return tool_registry.responses_schemas(settings)


def tool_source(tool_name: str) -> str:
    spec = tool_registry.get(tool_name)
    return spec.source if spec is not None else ""


def dispatch(*, ctx: ToolContext, tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Route a tool call to the matching implementation, wrapped in a
    `tool.<name>` Braintrust span when tracing is on.

    Callers pass the parsed `arguments` JSON from OpenAI. Runtime
    validation lives inside each tool. Span inputs/outputs are digests,
    never full row payloads — spans carry topology, cost, and decisions;
    the row evidence stays in the loop's own event stream.
    """
    # `_IMPLS` first so tests can monkeypatch a built-in; registry for
    # everything registered by other modules.
    spec = tool_registry.get(tool_name)
    impl = _IMPLS.get(tool_name) or (spec.impl if spec is not None else None)
    if impl is None:
        raise InvalidToolArgsError(f"unknown_tool: {tool_name!r}")
    if not (ctx.settings.agent_trace_sessions and braintrust_tracing.is_enabled()):
        return impl(ctx=ctx, args=args)
    with braintrust_tracing.trace_span(
        name=f"tool.{tool_name}",
        parent=ctx.trace_parent,
        input_=_args_digest(tool_name, args),
    ) as span:
        try:
            result = impl(ctx=ctx, args=args)
        except Exception as exc:
            # The span must close with an error status even when the
            # tool blows up — the loop upstream converts the exception
            # into a tool_error message for the model.
            span.log(output={"status": "tool_error", "message": str(exc)})
            raise
        span.log(
            output={
                "status": str(result.get("status", "ok")),
                **_result_digest(tool_name, result),
            }
        )
        return result


# ── Span digests ──
#
# Keep spans small: full SQL text and rationale are worth logging for
# run_sql; row payloads truncate to the first few rows; candidate lists
# reduce to identifiers + distance.

_SPAN_ROWS_CAP = 3


def _args_digest(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
    if tool_name == "run_sql":
        return {"sql": args.get("sql"), "rationale": args.get("rationale")}
    # The remaining tools take short queries and id lists only.
    return dict(args)


def _result_digest(tool_name: str, result: dict[str, Any]) -> dict[str, Any]:
    if tool_name in ("search_datasets", "search_columns"):
        candidates = result.get("candidates") or []
        keep = ("package_id", "column_name", "distance")
        return {
            "candidates": [{k: c.get(k) for k in keep if k in c} for c in candidates if isinstance(c, dict)],
            "candidate_count": len(candidates),
        }
    if tool_name == "list_documents":
        documents = result.get("documents") or []
        return {
            "documents": [
                {
                    "document_id": d.get("document_id"),
                    "package_id": d.get("package_id"),
                    "row_count": d.get("row_count"),
                    "column_count": len(d.get("columns") or []),
                }
                for d in documents
                if isinstance(d, dict)
            ],
            "document_count": len(documents),
        }
    if tool_name == "sample_rows":
        rows = result.get("rows") or []
        return {"rows": rows[:_SPAN_ROWS_CAP], "row_count": len(rows)}
    if tool_name == "run_sql":
        digest = {
            k: result.get(k)
            for k in (
                "row_count",
                "bytes_billed",
                "elapsed_ms",
                "reason",
                "normalizations",
                "null_ratio_warning",
                "aggregate_null_note",
            )
            if k in result
        }
        rows = result.get("rows")
        if isinstance(rows, list):
            digest["rows"] = rows[:_SPAN_ROWS_CAP]
        return digest
    if tool_name == "describe_corpus":
        return {
            k: result.get(k)
            for k in (
                "packages",
                "documents_loaded",
                "rows_total",
                "latest_load_at",
            )
            if k in result
        }
    return {}


# ── run_sql NULL-ratio advisory ──


_NULL_RATIO_MESSAGE = (
    "These columns are mostly NULL in the result. This usually means "
    "the referenced key does not semantically match the row bodies of "
    "the inlined documents — a mislabeled or wrong column, or the "
    "wrong document. Reconsider the column and document choice "
    "(list_documents sample_values help) before treating this as "
    "'no data'."
)


def compute_null_ratio_warning(
    *,
    sql: str,
    rows: list[dict[str, Any]],
    settings: Settings,
    aggregate_columns: set[str] | None = None,
) -> dict[str, Any] | None:
    """Advisory when result columns are mostly NULL. None when clean.

    Zero-row results never warn (that is a different signal), and
    neither do `document_id` nor the outputs of ungrouped aggregate
    functions — those get the separate `aggregate_null_note` when they
    come back all-NULL. Pass `aggregate_columns` when the caller has
    already computed `_scalar_aggregate_columns(sql)` to avoid a second
    parse."""
    if not rows:
        return None
    if aggregate_columns is None:
        aggregate_columns = _scalar_aggregate_columns(sql)
    excluded = {"document_id"} | aggregate_columns
    all_columns: dict[str, None] = {}
    for row in rows:
        for col in row:
            all_columns.setdefault(col, None)
    flagged: dict[str, float] = {}
    for col in all_columns:
        if col in excluded:
            continue
        nulls = sum(1 for row in rows if row.get(col) is None)
        ratio = nulls / len(rows)
        if ratio >= settings.agent_null_ratio_threshold:
            flagged[col] = round(ratio, 4)
    if not flagged:
        return None
    _LOG.info(
        "agent_null_ratio_warning_emitted",
        columns=sorted(flagged),
        row_count=len(rows),
    )
    return {"columns": flagged, "message": _NULL_RATIO_MESSAGE}


_AGGREGATE_NULL_MESSAGE = (
    "These aggregate columns are NULL. That can mean zero matching "
    "rows OR that the referenced key exists but holds no "
    "numeric/parseable values in the inlined documents. Before "
    "answering 'no data', verify with a COUNT(*) over the same WHERE "
    "clause and check the column's sample values in list_documents."
)


def compute_aggregate_null_note(
    *, rows: list[dict[str, Any]], aggregate_columns: set[str]
) -> dict[str, Any] | None:
    """Advisory when an ungrouped-aggregate output column is entirely
    NULL. None when clean.

    The NULL-ratio warning deliberately skips these columns (a NULL
    SUM is a legitimate zero-match result), but an all-NULL aggregate
    is also exactly how a semantically wrong column reads — so the
    model gets a neutral disambiguation nudge instead of silence."""
    if not rows or not aggregate_columns:
        return None
    all_null = sorted(
        col
        for col in aggregate_columns
        if any(col in row for row in rows) and all(row.get(col) is None for row in rows)
    )
    if not all_null:
        return None
    _LOG.info("agent_aggregate_null_note_emitted", columns=all_null)
    return {"columns": all_null, "message": _AGGREGATE_NULL_MESSAGE}


def _scalar_aggregate_columns(sql: str) -> set[str]:
    """Output names of aggregate expressions in GROUP-BY-less SELECTs.

    Only ungrouped aggregates can produce rows from zero inputs, so
    those are the columns the NULL-ratio advisory must not flag.
    Grouped aggregates over zero rows produce zero rows — already
    excluded. Window functions (`SUM(...) OVER (...)`) produce one
    value per input row and stay in the advisory's scope. Unaliased
    projections get BigQuery's positional auto-names (`f0_`, `f1_`, …
    counted over the anonymous projections only)."""
    try:
        tree = sqlglot.parse_one(sql, dialect="bigquery")
    except Exception:
        return set()
    if tree is None:
        return set()
    names: set[str] = set()
    for select in tree.find_all(exp.Select):
        if select.args.get("group") is not None:
            continue
        anonymous_index = 0
        for projection in select.expressions:
            name = projection.alias_or_name
            if not name:
                name = f"f{anonymous_index}_"
                anonymous_index += 1
            has_scalar_agg = any(
                agg.find_ancestor(exp.Window) is None for agg in projection.find_all(exp.AggFunc)
            )
            if has_scalar_agg:
                names.add(name)
    return names


# ── Unknown document id check ──

# How much of a leading run two ids must share before one is offered as
# what the other meant. Ids are 64-char SHA-256 hex, so a 16-char shared
# prefix is far past coincidence and comfortably inside the length of a
# realistic transcription slip.
_ID_PREFIX_HINT = 16


def _shared_prefix(a: str, b: str) -> int:
    # `strict=False` is the point: a mistyped id is usually the *wrong
    # length*, and the observed one was 50 characters against 64.
    n = 0
    for x, y in zip(a, b, strict=False):
        if x != y:
            break
        n += 1
    return n


def check_document_ids_known(*, sql: str, state: LoopState) -> tuple[list[dict[str, Any]], str | None]:
    """Verify every inlined `document_id` was actually listed this turn.

    Returns `(unknown, formatted_message)`. Empty = clean.

    A document id is a 64-character hex digest that the model has to copy
    verbatim out of `list_documents`, and copying it is a thing models
    get wrong: an observed turn dropped a 14-character run out of the
    middle of one. Nothing caught it. The guard checks only that a
    *literal* `document_id IN (...)` predicate exists, not that the ids
    are real, and the pairing check skips any doc it has no columns for —
    which an invented id is. So the query passed every gate, matched zero
    rows, and the model reported that the data was not there.

    An id that does not exist can only ever return nothing, so refusing
    it costs no working query and converts a silent empty result into a
    correctable error.

    Skipped when `list_documents` did not run this turn: `POST /sql/run`
    drives this tool with a scratch state, and an inline retry may reuse
    an id from an earlier turn that this state cannot vouch for. In both
    cases the guard's literal-filter rule still applies.
    """
    if not state.known_document_ids:
        return [], None

    unknown: list[dict[str, Any]] = []
    for doc_id in sorted(extract_inlined_document_ids(sql)):
        if doc_id in state.known_document_ids:
            continue
        # A near-identical id is almost certainly the one it meant, and
        # saying so turns "that id is wrong" into "use this one".
        near = sorted(
            known for known in state.known_document_ids if _shared_prefix(known, doc_id) >= _ID_PREFIX_HINT
        )
        unknown.append({"document_id": doc_id, "did_you_mean": near})

    if not unknown:
        return [], None

    lines = [
        "unknown_document_id: the SQL inlines document ids that "
        "list_documents did not return this turn. An id that does not "
        "exist matches zero rows, which is NOT evidence that the data is "
        "missing."
    ]
    for u in unknown:
        lines.append(f"  - '{u['document_id']}' is not a listed document.")
        if u["did_you_mean"]:
            lines.append(
                f"    You most likely meant: {u['did_you_mean']} — copy it exactly, all 64 characters."
            )
    lines.append(
        "Fix: re-read the `document_id` values from list_documents and "
        "copy one verbatim. Do not shorten, abbreviate, or retype them "
        "from memory."
    )
    return unknown, "\n".join(lines)


# ── Doc/column pairing check ──


# `$.<key>` — the top-level JSONPath key, either bare or double-quoted.
# Bare keys allow leading digits and hyphens here because we want to
# CATCH those references (the prompt tells the model to quote them,
# but this regex is the safety net for when the model doesn't). If a
# bare `$.2020-21_Foo` sneaks through we still want to know the model
# intended the key `2020-21_Foo` so we can pairing-check it.
def _pairing_scopes(sql: str) -> list[str]:
    """Split a set-operation query into its arms so each SELECT is
    pairing-checked only against the documents it inlines.

    A per-doc `UNION ALL` split is the sanctioned way to combine
    columns that don't co-occur in one document; checking the whole
    SQL cross-products every column against every doc and falsely
    rejects it. Anything that isn't a top-level set operation — or
    doesn't parse — is checked whole, as before."""
    try:
        tree = sqlglot.parse_one(sql, dialect="bigquery")
    except Exception:
        return [sql]
    set_op = getattr(exp, "SetOperation", exp.Union)
    if not isinstance(tree, set_op):
        return [sql]
    arms: list[str] = []

    def _collect(node: exp.Expression) -> None:
        if isinstance(node, set_op):
            _collect(node.this)
            _collect(node.expression)
        else:
            arms.append(node.sql(dialect="bigquery"))

    _collect(tree)
    return arms or [sql]


def check_doc_column_pairing(*, sql: str, state: LoopState) -> tuple[list[dict[str, Any]], str | None]:
    """Verify every JSONPath column reference exists in every inlined doc.

    Returns `(violations, formatted_message)`. Empty violations = clean.

    Set-operation arms are checked independently (see
    `_pairing_scopes`) so a per-doc UNION ALL split passes.

    Skips the check when the model hasn't populated `doc_columns` this
    turn (e.g. an inline retry that reuses a prior turn's known doc_id
    that we can't validate). The sql_guard's document_id filter check
    still rejects unknown-doc-shape queries; this check adds the
    column-level layer on top.
    """
    if not state.doc_columns:
        return [], None

    violations: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for scope_sql in _pairing_scopes(sql):
        columns_referenced = extract_json_path_columns(scope_sql)
        doc_ids_referenced = extract_inlined_document_ids(scope_sql)

        if not columns_referenced or not doc_ids_referenced:
            continue

        for doc_id in sorted(doc_ids_referenced):
            available = state.doc_columns.get(doc_id)
            if available is None:
                continue
            available_set = set(available)
            for col in sorted(columns_referenced):
                if col in available_set or (col, doc_id) in seen:
                    continue
                seen.add((col, doc_id))
                # A recovered name counts as "having" the column for the
                # purpose of pointing the model somewhere useful: it was
                # shown that name, and being told only that the column
                # does not exist here is the confusing error this whole
                # effort exists to remove.
                other_docs = sorted(
                    d
                    for d, cols in state.doc_columns.items()
                    if col in cols or col in state.doc_recovered_names.get(d, {}).values()
                )
                violations.append(
                    {
                        "column": col,
                        "doc_id": doc_id,
                        "available_columns": list(available),
                        "other_docs_with_column": other_docs,
                        # The name it most likely meant in *this* doc.
                        # Listing the available columns has proved not to
                        # be enough on its own: a model that has already
                        # committed to a name reads a list as evidence
                        # the name is absent rather than as the menu.
                        "did_you_mean": match_columns(col, available),
                    }
                )
    if not violations:
        return [], None

    lines = [
        "doc_column_pairing_violation: the SQL references columns that "
        "do not exist in the document(s) it inlined. This is the most "
        "common cause of an all-NULL result."
    ]
    for v in violations:
        lines.append(
            f"  - Column '{v['column']}' is NOT in document '{v['doc_id']}'. "
            f"That doc's columns are: {v['available_columns']}."
        )
        if v["did_you_mean"]:
            lines.append(
                f"    In THIS document you most likely meant: "
                f"{v['did_you_mean']}. Re-run with that exact name."
            )
        if v["other_docs_with_column"]:
            lines.append(f"    The column DOES exist in these documents: {v['other_docs_with_column']}.")
        else:
            lines.append(
                "    The column does not exist in any document from "
                "list_documents this turn. If you meant this string as "
                "a VALUE (e.g. an organization name), it is likely a "
                "value in one of the doc's own text columns "
                "(Organization / Description / Name-like). Use "
                "`JSON_VALUE(..., '$.Organization') = '<the string>'` "
                "instead of referencing it as a column."
            )
    lines.append(
        "Fix: either inline a different document_id from list_documents "
        "that contains the columns you need, or drop the missing column "
        "reference. Do not retry with the same doc/column pairing."
    )
    return violations, "\n".join(lines)


# ── Helpers ──


def _get_or_embed(*, ctx: ToolContext, query: str) -> list[float]:
    # For the current turn the user's original question is embedded up
    # front and stored in state.question_vec. Follow-up tool queries
    # rephrase, and we re-embed those. The state cache holds the *most
    # recent* embedding so back-to-back identical rephrasings share it.
    cache_attr = f"_embed_{hash(query)}"
    cached = getattr(ctx.state, cache_attr, None)
    if isinstance(cached, list):
        return cached
    if ctx.state.question_vec is None and query == ctx.state.question:
        vec = embed_question(
            openai_client=ctx.openai_client,
            question=query,
            settings=ctx.settings,
        )
        ctx.state.question_vec = vec
        setattr(ctx.state, cache_attr, vec)
        return vec
    if query == ctx.state.question and ctx.state.question_vec is not None:
        return ctx.state.question_vec
    vec = embed_question(
        openai_client=ctx.openai_client,
        question=query,
        settings=ctx.settings,
    )
    setattr(ctx.state, cache_attr, vec)
    return vec


def _require_str(args: dict[str, Any], key: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise InvalidToolArgsError(f"missing_or_empty: {key!r}")
    return value


def _require_str_list(args: dict[str, Any], key: str) -> list[str]:
    value = args.get(key)
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise InvalidToolArgsError(f"invalid_string_list: {key!r}")
    return list(value)


def _optional_int(args: dict[str, Any], key: str, *, default: int, min_: int, max_: int) -> int:
    value = args.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidToolArgsError(f"non_integer: {key!r}")
    if value < min_ or value > max_:
        raise InvalidToolArgsError(f"out_of_range: {key!r} must be in [{min_}, {max_}]")
    return int(value)


def _jsonable(row: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in row.items():
        out[str(k)] = _coerce(v)
    return out


def _coerce(value: Any) -> Any:
    # BQ row values can be datetime/date/Decimal/bytes — cast anything
    # non-JSON-native to str so json.dumps never blows up when the loop
    # ships the tool result back to OpenAI.
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): _coerce(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_coerce(v) for v in value]
    return str(value)


# `sample_rows` uses the raw.rows JOIN raw.documents shape from 3.3.1.
# `LIMIT` is inlined as a query parameter and the tool caps `n` at 10
# via the schema.
_SAMPLE_ROWS_SQL = """
SELECT
  r.document_id,
  r.row_index,
  r.row AS row
FROM `{project_id}.{dataset}.{rows_table}` AS r
JOIN `{project_id}.{dataset}.{documents_table}` AS d USING (document_id)
WHERE d.package_id = @pkg
LIMIT @n
""".strip()


# Re-exported so the loop and tests can reach it without importing
# `time` and asserting perf inline. Currently only used to defensively
# stamp tool durations in future work.
_MONOTONIC = time.monotonic


# ── Tool registrations from other modules (one line each) ──
#
# Streams add their tools here. Keep this block at the end of the file;
# on a rebase conflict keep both sides.

from semantic_enrich.core import gov_web_tools  # noqa: E402

tool_registry.register(gov_web_tools.SEARCH_GOVERNMENT_WEB)
tool_registry.register(gov_web_tools.FETCH_GOV_DOCUMENT)


from semantic_enrich.core import politician_tools  # noqa: E402

tool_registry.register(politician_tools.POLITICIAN_PROFILE)
