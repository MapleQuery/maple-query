from __future__ import annotations

from semantic_enrich.core.agent import answer_check as ac
from semantic_enrich.core.coverage import Coverage

GOV = "https://www.canada.ca/en/employment-social-development/news/2026/minimum-wage.html"


def test_links_kept_only_when_gov_and_returned() -> None:
    text = (
        f"Wage is $18.15 [ESDC]({GOV}). See [wiki](https://en.wikipedia.org/wiki/X) "
        "and [memory](https://www.canada.ca/made-up-page) and https://example.com/a. "
        "Dataset [D](/datasets/abc)."
    )
    out, stripped = ac.strip_links(text, {GOV})
    assert f"[ESDC]({GOV})" in out
    assert "wikipedia" not in out and "made-up-page" not in out and "example.com" not in out
    assert "wiki" in out and "memory" in out  # link text survives
    assert "[D](/datasets/abc)" in out
    assert set(stripped) == {
        "https://en.wikipedia.org/wiki/X",
        "https://www.canada.ca/made-up-page",
        "https://example.com/a",
    }


def test_link_matching_ignores_www_and_trailing_slash() -> None:
    out, stripped = ac.strip_links("[P](https://premier.novascotia.ca)", {"https://premier.novascotia.ca/"})
    assert stripped == [] and "(https://premier.novascotia.ca)" in out


def test_numbers_extraction_skips_years_ids_and_small_counts() -> None:
    nums = ac.answer_numbers(
        "In 2024-25 table 18-10-0004-01 shows 3 items worth $1.2 billion, up 4.5% from 2023; "
        "about 12,345 people, on 2026-04-01 under Bill C-5."
    )
    assert [n.text for n in nums] == ["$1.2 billion", "4.5%", "12,345"]


def test_supported_is_scale_and_rounding_aware() -> None:
    corpus = ac.corpus_values(['{"value": 1234567890, "pct": 0.045, "n": 12345.4}'])
    for txt in ("$1.2 billion", "$1.23 billion", "4.5%", "12,345"):
        (n,) = ac.answer_numbers(f"x {txt} y")
        assert ac.supported(n, corpus), txt
    (bad,) = ac.answer_numbers("x $1.5 billion y")
    assert not ac.supported(bad, corpus)


def test_readable_prose_matches_exact_calculate_result() -> None:
    """Prose says "$2.23 billion"; the tool output has the exact sum."""
    corpus = ac.corpus_values(['{"total": {"value": 2225545586.34}}'])
    for txt in ("$2.23 billion", "$2.2 billion", "$2.226 billion", "$2,225,545,586.34"):
        (n,) = ac.answer_numbers(f"Together they received {txt}.")
        assert ac.supported(n, corpus), txt
    (bad,) = ac.answer_numbers("Together they received $2.3 billion.")
    assert not ac.supported(bad, corpus)


def test_repair_prompt_asks_for_results_not_working() -> None:
    (bad,) = ac.answer_numbers("x $9.9 billion y")
    prompt = ac.repair_prompt([bad], absolutes=False)
    assert "Do not write out arithmetic" in prompt


def test_web_quote_magnitudes_count_as_tool_values() -> None:
    corpus = ac.corpus_values(['{"quote": "an investment of $4.3 billion over five years"}'])
    (n,) = ac.answer_numbers("It invests $4.3B.")
    assert ac.supported(n, corpus)


def test_drop_sentence_and_table_row_with_unsupported_number() -> None:
    text = (
        "Total was $5 million. It rose 3.2% last year.\n\n"
        "| Year | $ |\n|---|---|\n| 2024 | $9.9M |\n| 2025 | $5M |"
    )
    bad = [n for n in ac.answer_numbers(text) if n.text in ("3.2%", "$9.9M")]
    out, dropped = ac.drop_sentences_with(text, bad)
    assert dropped == 2
    assert (
        "3.2%" not in out
        and "$9.9M" not in out
        and "Total was $5 million." in out
        and "| 2025 | $5M |" in out
    )


def _run(answer: str, *, texts: list[str], urls: set[str], covs: list[Coverage], repair=None):  # type: ignore[no-untyped-def]
    return ac.run(answer, question="q", tool_texts=texts, returned_urls=urls, coverages=covs, repair=repair)


def test_repair_called_once_then_drop() -> None:
    calls: list[str] = []

    def repair(prompt: str) -> str:
        calls.append(prompt)
        return f"It was $7 million [S]({GOV}). Another figure: $8 million."

    res = _run(
        f"It was $9 million [S]({GOV}).",
        texts=['{"amount": 7000000}'],
        urls={GOV},
        covs=[Coverage(source="x", dataset="S", url=GOV, complete=True)],
        repair=repair,
    )
    assert len(calls) == 1 and "$9 million" in calls[0]
    assert res.repaired and res.unsupported == ["$8 million"] and res.sentences_dropped == 1
    assert "$7 million" in res.text and "$8 million" not in res.text


def test_partial_coverage_scopes_totals_and_renders_line() -> None:
    cov = Coverage(source="ckan", dataset="Grants", url=GOV, cap_hit=True, rows_seen=1000, rows_total=5000)
    res = _run(
        f"A total of $7 million went out [G]({GOV}).", texts=['{"t": 7000000}'], urls={GOV}, covs=[cov]
    )
    assert res.text.startswith("at least $7 million") or "at least $7 million" in res.text
    assert res.absolutes_scoped == 1
    assert "read 1,000 of 5,000 rows" in res.coverage_line
    assert res.text.rstrip().endswith("_")
    assert res.citations >= 1


def test_complete_coverage_leaves_totals() -> None:
    cov = Coverage(source="statcan", dataset="T", url=GOV, complete=True)
    res = _run(f"A total of $7 million [T]({GOV}).", texts=['{"v": 7000000}'], urls={GOV}, covs=[cov])
    assert "A total of $7 million" in res.text and res.absolutes_scoped == 0
