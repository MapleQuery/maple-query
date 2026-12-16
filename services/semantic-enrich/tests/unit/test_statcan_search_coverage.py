from __future__ import annotations

from typing import Any

from semantic_enrich.clients.bq import BoundedQueryResult
from semantic_enrich.core import statcan_tools

CUBES = [
    {
        "productId": 18100004,
        "cubeTitleEn": "Consumer Price Index, monthly, not seasonally adjusted",
        "archived": "2",
        "cubeStartDate": "1914-01-01",
        "cubeEndDate": "2026-10-01",
        "frequencyCode": 6,
    },
    {
        "productId": 34100126,
        "cubeTitleEn": "Canada Mortgage and Housing Corporation, housing starts",
        "archived": "2",
        "cubeStartDate": "1990-01-01",
        "cubeEndDate": "2025-12-01",
        "frequencyCode": 12,
    },
    {
        "productId": 11100001,
        "cubeTitleEn": "Rent paid by tenant households",
        "archived": "1",
        "cubeStartDate": "1990-01-01",
        "cubeEndDate": "2001-12-01",
        "frequencyCode": 12,
    },
]


def test_synonym_list_is_frozen() -> None:
    """Meaning search replaced hand-kept synonyms: add vocabulary to the
    embedding index (TABLE_ALIASES feed it), not to this map."""
    assert len(statcan_tools._SYNONYMS) <= 44
    assert len(statcan_tools._PHRASES) <= 8


def test_fusion_keeps_both_signals_and_says_which() -> None:
    lexical = statcan_tools.lexical_ranked(CUBES, "consumer price index")
    out = statcan_tools.fuse(CUBES, lexical, [34100126, 18100004], k=3)
    assert out[0]["product_id"] == 18100004
    assert set(out[0]["matched_by"]) == {"keywords", "meaning"}
    assert {c["product_id"] for c in out} >= {34100126}
    assert next(c for c in out if c["product_id"] == 34100126)["matched_by"] == ["meaning"]


def test_meaning_finds_what_keywords_miss() -> None:
    assert statcan_tools.lexical_ranked(CUBES, "what do landlords charge") == []
    out = statcan_tools.fuse(CUBES, [], [11100001], k=3)
    assert out[0]["product_id"] == 11100001


class FakeBq:
    def run_bounded_query(self, sql: str, **kw: Any) -> BoundedQueryResult:
        assert "ML.DISTANCE(embedding, @q, 'COSINE')" in sql
        return BoundedQueryResult(
            rows=[{"product_id": 11100001}],
            total_bytes_billed=0,
            slot_ms=0,
            elapsed_ms=1,
            timed_out=False,
            error=None,
        )


def test_vector_ranked_reads_the_index() -> None:
    assert statcan_tools.vector_ranked(FakeBq(), lambda xs: [[0.1, 0.2]], "p", "rent") == [11100001]


def test_data_coverage_complete_only_when_every_series_has_values() -> None:
    meta = {"productId": 18100004, "cubeTitleEn": "CPI", "releaseTime": "2026-11-18T08:30"}
    rows = [
        {"series": "a", "period": "2026-09", "value": 1.0},
        {"series": "a", "period": "2026-10", "value": 2.0},
    ]
    ok = statcan_tools.data_coverage(meta, [{"series": "a", "points": [[1]]}], rows)
    assert ok.complete and ok.as_of == "2026-11-18" and ok.period == "2026-09 to 2026-10"
    bad = statcan_tools.data_coverage(
        meta, [{"series": "a", "points": [[1]]}, {"series": "b", "missing": True}], rows
    )
    assert not bad.complete and "1 of 2 series" in bad.note
