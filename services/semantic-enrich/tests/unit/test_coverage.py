from __future__ import annotations

from semantic_enrich.core import coverage
from semantic_enrich.core.coverage import Coverage


def test_round_trip_and_lenient_parse() -> None:
    c = Coverage(
        source="statcan",
        dataset="CPI",
        url="https://www150.statcan.gc.ca/x",
        period_start="2020-01",
        period_end="2026-10",
        complete=True,
        rows_seen=82,
    )
    assert Coverage.from_dict(c.to_dict()) == c
    assert Coverage.from_dict({"source": "x", "unknown": 1, "rows_seen": "bad"}) == Coverage(source="x")
    assert Coverage.from_dict({"dataset": "no source"}) is None
    assert Coverage.from_dict(None) is None


def test_cap_hit_is_never_complete() -> None:
    c = Coverage(source="ckan", complete=True, cap_hit=True)
    assert not c.is_complete()
    assert not coverage.all_complete([c])
    assert not coverage.all_complete([])
    assert coverage.all_complete([Coverage(source="a", complete=True)])


def test_attach_and_from_result() -> None:
    result = coverage.attach({"status": "ok"}, Coverage(source="web"))
    assert coverage.from_result(result) == Coverage(source="web")
    assert coverage.from_result({"status": "ok"}) is None


def test_render_line_keeps_least_complete_and_mentions_partial() -> None:
    a = Coverage(source="ckan", dataset="Grants", url="https://open.canada.ca/g", complete=True)
    b = Coverage(
        source="ckan",
        dataset="Grants",
        url="https://open.canada.ca/g",
        cap_hit=True,
        rows_seen=1000,
        rows_total=48211,
    )
    line = coverage.render_coverage_line([a, b])
    assert line.startswith("Coverage: [Grants](https://open.canada.ca/g)")
    assert "read 1,000 of 48,211 rows" in line
    assert coverage.render_coverage_line([]) == ""


def test_render_line_states_every_selection_method_for_a_dataset() -> None:
    a = Coverage(
        source="facts", dataset="Contracts", url="u", complete=True, method="selected by economic object code"
    )
    b = Coverage(
        source="facts", dataset="Contracts", url="u", complete=True, method="matched words; not a code"
    )
    c = Coverage(source="facts", dataset="Contracts", url="u", complete=True)
    line = coverage.render_coverage_line([a, b, c, a])
    assert line.count("selected by economic object code") == 1
    assert "matched words; not a code" in line
    assert Coverage.from_dict(a.to_dict()) == a
