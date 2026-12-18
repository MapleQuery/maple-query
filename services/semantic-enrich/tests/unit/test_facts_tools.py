from __future__ import annotations

import json
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from semantic_enrich.clients.bq import BoundedQueryResult
from semantic_enrich.core import facts_tools
from semantic_enrich.core.facts_names import org_key, person_key

FIXTURE = Path(__file__).resolve().parents[3] / "facts-load" / "tests" / "fixtures" / "name_keys.json"


def test_name_keys_match_facts_load() -> None:
    """Same keys facts-load writes; the fixture is shared with its tests."""
    fixture = json.loads(FIXTURE.read_text())
    for raw, key in fixture["org_key"].items():
        assert org_key(raw) == key, raw
    for raw, key in fixture["person_key"].items():
        assert person_key(raw) == key, raw


def sql_for(args: dict[str, Any]) -> dict[str, tuple[str, list[Any]]]:
    return facts_tools.build_sql(facts_tools.parse_args(args), "p")


def params(stmt: tuple[str, list[Any]]) -> dict[str, Any]:
    return {p.name: getattr(p, "value", None) if hasattr(p, "value") else p.values for p in stmt[1]}


def test_grants_totals_use_latest_amendment_only() -> None:
    sql, _ = sql_for({"table": "grants", "name": "University of Toronto"})["totals"]
    assert "is_latest_amendment" in sql
    assert "`p.facts.grants`" in sql
    sql, _ = sql_for({"table": "grants", "include_all_amendments": True})["totals"]
    assert "is_latest_amendment" not in sql


def test_name_is_matched_word_by_word_on_the_key() -> None:
    stmts = sql_for({"table": "contracts", "name": "McKinsey & Co."})
    sql, ps = stmts["totals"]
    assert "REGEXP_CONTAINS(vendor_key, @name_re_0)" in sql
    values = [p.value for p in ps if p.name.startswith("name_re_")]
    assert values == [r"(^| )MCKINSEY( |$)", r"(^| )AND( |$)", r"(^| )COMPANY( |$)"]
    assert "names" in stmts  # spellings that matched are always reported


def test_person_names_use_person_key() -> None:
    _, ps = sql_for({"table": "travel", "name": "Carney, Right Honourable Mark"})["totals"]
    assert [p.value for p in ps if p.name.startswith("name_re_")] == [r"(^| )MARK( |$)", r"(^| )CARNEY( |$)"]


def test_values_are_parameters_never_inlined() -> None:
    sql, _ = sql_for({"table": "grants", "text": "x'; DROP TABLE y; --", "department": "a' OR 1=1"})["totals"]
    assert "DROP" not in sql and "1=1" not in sql


@pytest.mark.parametrize(
    "bad",
    [
        {"table": "payroll"},
        {"table": "grants", "filters": {"agreement_value; --": "1"}},
        {"table": "grants", "group_by": ["recipient_legal_name"]},
        {"table": "travel", "country": {"code": "UA", "name": "Ukraine"}},
        {"table": "grants", "fiscal_year": "last year"},
        {"table": "grants", "mode": "sql"},
        {"table": "grants", "category": ["professional_services"]},
        {"table": "contracts", "category": ["consulting stuff"]},
        {"table": "contracts", "category": ["9999"]},
        {"table": "contracts", "program": "summer jobs"},
    ],
)
def test_bad_args_are_model_fixable_errors(bad: dict[str, Any]) -> None:
    with pytest.raises(facts_tools.FactsArgsError):
        facts_tools.parse_args(bad)


def test_fiscal_year_forms() -> None:
    q = facts_tools.parse_args({"table": "grants", "fiscal_year": "2023-2024"})
    assert q.fiscal_year_from == q.fiscal_year_to == "2023-24"
    q = facts_tools.parse_args({"table": "grants", "fiscal_year_from": "2019"})
    assert q.fiscal_year_from == "2019-20"


def test_country_splits_domestic_mentions_out() -> None:
    stmts = sql_for({"table": "grants", "country": {"code": "ua", "name": "Ukraine"}})
    assert "match_basis != 'domestic_mention'" in stmts["totals"][0]
    assert "country" in stmts


def test_time_series_sql_is_newest_first() -> None:
    sql, _ = sql_for({"table": "grants", "group_by": ["fiscal_year"]})["groups"]
    assert "ORDER BY fiscal_year DESC" in sql


class FakeBq:
    def __init__(self, manifest: list[dict[str, Any]], results: dict[str, list[dict[str, Any]]]) -> None:
        self.manifest, self.results = manifest, results
        self.sql: list[str] = []

    def run_bounded_query(self, sql: str, **kw: Any) -> BoundedQueryResult:
        self.sql.append(sql)
        if "load_manifest" in sql:
            rows = self.manifest
        elif "@known_codes" in sql:
            rows = self.results.get("uncoded", [{"count": 0, "value": None}])
        elif "GROUP BY code" in sql:
            rows = self.results.get("category_codes", [])
        elif "GROUP BY program" in sql:
            rows = self.results.get("programs", [])
        elif "GROUP BY key" in sql:
            rows = self.results.get("names", [])
        elif "GROUP BY" in sql:
            rows = self.results.get("groups", [])
        elif "ORDER BY" in sql:
            rows = self.results.get("rows", [])
        else:
            rows = self.results["totals"]
        return BoundedQueryResult(
            rows=rows, total_bytes_billed=0, slot_ms=0, elapsed_ms=1, timed_out=False, error=None
        )


LIVE = {
    "status": "live",
    "reason": None,
    "source_last_modified": datetime(2026, 12, 16, 6, 55, tzinfo=UTC),
    "loaded_rows": 100,
    "publisher_rows_before": 100,
    "publisher_rows_after": 100,
    "period_min": "2005-06",
    "period_max": "2026-27",
    "finished_at": datetime(2026, 12, 16, 12, tzinfo=UTC),
}


@pytest.fixture(autouse=True)
def _no_cache() -> None:
    facts_tools._SNAPSHOTS.clear()


def test_result_is_complete_with_as_of_and_flags_current_year() -> None:
    bq = FakeBq(
        [LIVE],
        {
            "totals": [
                {
                    "count": 3,
                    "value": Decimal("30"),
                    "fy_min": "2024-25",
                    "fy_max": "2026-27",
                    "date_min": date(2024, 5, 1),
                    "date_max": date(2026, 5, 1),
                    "distinct_names": 1,
                }
            ],
            "groups": [
                {"fiscal_year": "2026-27", "count": 1, "value": Decimal("10")},
                {"fiscal_year": "2024-25", "count": 2, "value": Decimal("20")},
            ],
        },
    )
    out = facts_tools.run(bq, "p", {"table": "grants", "group_by": ["fiscal_year"]}, today=date(2026, 12, 16))
    cov = out["coverage"]
    assert cov["complete"] is True and cov["cap_hit"] is False
    assert cov["as_of"] == "2026-12-16"
    assert cov["rows_seen"] == cov["rows_total"] == 3
    assert "not amounts paid" in cov["note"] and "2026-27 is in progress" in cov["note"]
    assert [g["fiscal_year"] for g in out["groups"]] == ["2024-25", "2026-27"]
    assert out["groups"][1]["in_progress"] is True
    assert out["totals"]["value"] == 30.0
    json.dumps(out)  # JSON-safe for the model


def test_unknown_dates_are_counted_labelled_and_kept_out_of_periods() -> None:
    bq = FakeBq(
        [LIVE],
        {
            "totals": [
                {
                    "count": 5,
                    "value": Decimal("50"),
                    "fy_min": "2022-23",
                    "fy_max": "2024-25",
                    "date_min": date(2022, 5, 1),
                    "date_max": date(2024, 5, 1),
                    "unknown_date": 2,
                    "distinct_names": 1,
                }
            ],
            "groups": [
                {"fiscal_year": "2024-25", "count": 2, "value": Decimal("20")},
                {"fiscal_year": "2022-23", "count": 1, "value": Decimal("10")},
                {"fiscal_year": None, "count": 2, "value": Decimal("20")},
            ],
        },
    )
    out = facts_tools.run(bq, "p", {"table": "grants", "group_by": ["fiscal_year"]}, today=date(2026, 12, 16))
    cov = out["coverage"]
    assert (cov["period_start"], cov["period_end"]) == ("2022-23", "2024-25")
    assert "2 matching record(s) have no usable agreement_start_date" in cov["note"]
    unknown = next(g for g in out["groups"] if g["fiscal_year"] == "unknown date")
    assert "in_progress" not in unknown and "likely_incomplete" not in unknown
    assert "COUNTIF(agreement_start_date IS NULL)" in bq.sql[1]


def test_quarantined_latest_load_is_disclosed_and_still_complete_snapshot() -> None:
    bad = {
        **LIVE,
        "status": "quarantined",
        "reason": "row_count_mismatch: loaded 99",
        "finished_at": datetime(2026, 12, 17, tzinfo=UTC),
    }
    bq = FakeBq(
        [bad, LIVE],
        {
            "totals": [
                {
                    "count": 0,
                    "value": None,
                    "fy_min": None,
                    "fy_max": None,
                    "date_min": None,
                    "date_max": None,
                    "distinct_names": 0,
                }
            ]
        },
    )
    out = facts_tools.run(bq, "p", {"table": "travel", "name": "Nobody Here"}, today=date(2026, 12, 18))
    assert "newer publisher data not yet loaded" in out["coverage"]["note"]
    assert out["coverage"]["as_of"] == "2026-12-16"
    assert "No record in Proactive Disclosure - Travel Expenses" in out["no_match"]


def test_no_snapshot_points_to_live_tool() -> None:
    out = facts_tools.run(FakeBq([], {}), "p", {"table": "contracts"})
    assert out["status"] == "source_error" and "query_open_canada" in out["message"]


def test_registered_with_the_agent() -> None:
    from semantic_enrich.core import agent_tools, tool_registry

    spec = tool_registry.get("query_federal_spending")
    assert spec is not None and spec.source == "facts"
    assert agent_tools.tool_source("query_federal_spending") == "facts"


# ── kinds of contract and program (category / program) ──


def test_category_selects_by_normalised_economic_object_code() -> None:
    stmts = sql_for(
        {"table": "contracts", "category": ["professional_services"], "group_by": ["department"], "limit": 5}
    )
    sql, _ = stmts["totals"]
    assert "LPAD(TRIM(economic_object_code), 4, '0')" in sql and "IN UNNEST(@cat_codes)" in sql
    codes = params(stmts["totals"])["cat_codes"]
    # Standard object 04 per the Chart of Accounts, including its 08xx codes.
    assert {"0473", "0491", "0420", "0811", "0859", "0881"} <= set(codes)
    assert "1250" not in codes and "0101" not in codes
    assert {"category_codes", "uncoded", "groups"} <= set(stmts)
    # Unclassifiable records are counted in the same scope without the category.
    assert "@cat_codes" not in stmts["uncoded"][0]


def test_economic_object_code_filter_matches_both_spellings() -> None:
    q = facts_tools.parse_args({"table": "contracts", "filters": {"economic_object_code": ["473"]}})
    assert q.filters["economic_object_code"] == ["0473"]
    sql, _ = facts_tools.build_sql(q, "p")["totals"]
    assert "LPAD(TRIM(economic_object_code), 4, '0')" in sql
    q = facts_tools.parse_args({"table": "contracts", "group_by": ["economic_object_code"]})
    assert q.group_by == ["economic_object"]


def test_program_matches_words_of_the_program_name() -> None:
    stmts = sql_for({"table": "grants", "program": "Canada Summer Jobs"})
    sql, _ = stmts["totals"]
    assert sql.count("STRPOS(LOWER(prog_name_en)") == 3
    assert "programs" in stmts
    assert params(stmts["totals"])["prog_initials"] == r"(^|[^A-Z])CSJ([^A-Z]|$)"
    assert facts_tools.program_initials(["strategic", "innovation", "fund"]) == "SIF"
    assert facts_tools.program_initials(["summer", "jobs"]) is None
    assert facts_tools.program_initials(["fund", "for", "the", "arts"]) is None


def test_sample_reads_only_the_spot_check_columns() -> None:
    q = facts_tools.parse_args({"table": "contracts"})
    sql, _ = facts_tools.build_sql(q, "p", with_sample=True)["rows"]
    assert "description_en" not in sql.rsplit("SELECT", 1)[-1]
    sql, _ = sql_for({"table": "contracts", "mode": "rows"})["rows"]
    assert "description_en" in sql.rsplit("SELECT", 1)[-1]


def _totals(count: int, value: str) -> dict[str, Any]:
    return {
        "count": count,
        "value": Decimal(value),
        "fy_min": "2023-24",
        "fy_max": "2023-24",
        "date_min": date(2023, 4, 1),
        "date_max": date(2024, 3, 31),
        "distinct_names": 9,
    }


def test_category_ranking_is_ranked_and_states_its_method() -> None:
    bq = FakeBq(
        [LIVE],
        {
            "totals": [_totals(30, "300")],
            "groups": [
                {
                    "department": "dnd-mdn",
                    "department_name": "National Defence",
                    "count": 20,
                    "value": Decimal("200"),
                },
                {
                    "department": "ssc-spc",
                    "department_name": "Shared Services",
                    "count": 10,
                    "value": Decimal("100"),
                },
            ],
            "category_codes": [{"code": "0473", "count": 10, "value": Decimal("150")}],
            "uncoded": [{"count": 4, "value": Decimal("7")}],
        },
    )
    out = facts_tools.run(
        bq,
        "p",
        {
            "table": "contracts",
            "category": ["professional_services"],
            "fiscal_year": "2023-24",
            "group_by": ["department"],
            "limit": 5,
        },
        today=date(2026, 12, 16),
    )
    assert [g["rank"] for g in out["groups"]] == [1, 2]
    match = out["category_match"]
    assert match["largest_codes"][0]["name"].startswith("Information technology")
    assert match["unclassifiable_in_scope"] == {"count": 4, "value": 7.0}
    assert "open.canada.ca/data/en/dataset/24969dcc" in match["code_list_source"]
    method = out["coverage"]["method"]
    assert "economic object code" in method and "standard object 04" in method
    assert "4 record(s)" in method and "lower bound" in method
    # Unclassifiable records may be this kind: totals are not complete.
    assert out["coverage"]["complete"] is False
    json.dumps(out)


def test_text_match_says_it_is_not_a_category() -> None:
    bq = FakeBq([LIVE], {"totals": [_totals(3, "30")], "groups": []})
    out = facts_tools.run(
        bq,
        "p",
        {"table": "contracts", "text": "professional services", "group_by": ["department"]},
        today=date(2026, 12, 16),
    )
    assert "free-text match, not a code-based category" in out["coverage"]["method"]
    assert "'professional', 'services'" in out["coverage"]["method"]


def test_program_match_lists_programs_and_method() -> None:
    bq = FakeBq(
        [LIVE],
        {
            "totals": [_totals(3, "30")],
            "groups": [],
            "programs": [
                {"program": "Youth - Canada Summer Jobs", "count": 2, "value": Decimal("20")},
                {"program": "Canada Summer Jobs - Other", "count": 1, "value": Decimal("10")},
            ],
        },
    )
    out = facts_tools.run(
        bq, "p", {"table": "grants", "program": "summer jobs", "group_by": ["name"]}, today=date(2026, 12, 16)
    )
    assert len(out["program_matches"]) == 2
    assert "program names (prog_name_en)" in out["coverage"]["method"]
    assert any("matched 2 program names" in n for n in out["notes"])


def test_time_series_groups_are_not_ranked() -> None:
    bq = FakeBq(
        [LIVE],
        {
            "totals": [_totals(3, "30")],
            "groups": [{"fiscal_year": "2023-24", "count": 3, "value": Decimal("30")}],
        },
    )
    out = facts_tools.run(bq, "p", {"table": "grants", "group_by": ["fiscal_year"]}, today=date(2026, 12, 16))
    assert "rank" not in out["groups"][0]


def test_category_with_every_record_coded_stays_complete() -> None:
    bq = FakeBq(
        [LIVE], {"totals": [_totals(3, "30")], "groups": [], "uncoded": [{"count": 0, "value": None}]}
    )
    out = facts_tools.run(bq, "p", {"table": "contracts", "category": ["0473"]}, today=date(2026, 12, 16))
    assert out["coverage"]["complete"] is True
    assert "lower bound" not in out["coverage"]["method"]
