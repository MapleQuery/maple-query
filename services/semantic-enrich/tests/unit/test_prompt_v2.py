"""The v2 system prompt: size bound + content contract.

Pins the best-effort product rule in the prompt (answer everything,
memory is never a source, scoped negatives) and keeps the refusal prose
of the old triage era from creeping back.
"""
from __future__ import annotations

import pytest

from semantic_enrich.config.settings import Settings
from semantic_enrich.core.agent_loop import load_system_prompt
from semantic_enrich.core.agent_tracing import count_prompt_tokens

# Tool guidance lives in tool descriptions; the prompt holds the
# product rules and the honesty contract.
PROMPT_V2_TOKEN_BUDGET = 2_000


def _rendered(**overrides: object) -> str:
    settings = Settings(**overrides)  # type: ignore[arg-type]
    prompt, prompt_hash = load_system_prompt(settings.agent_prompt_v2_path, settings)
    assert prompt_hash
    return prompt


def test_renders_under_budget() -> None:
    prompt = _rendered()
    tokens = count_prompt_tokens(prompt, model="gpt-4o")
    if tokens is None:
        pytest.skip("tiktoken encoding unavailable (offline, cold cache)")
    assert 300 < tokens <= PROMPT_V2_TOKEN_BUDGET


def test_best_effort_contract_present() -> None:
    prompt = _rendered()
    for phrase in (
        "Answer every question",
        "memory is never a source",
        "search_government_web",
        "fetch_gov_document",
        "no record in <dataset> covering <period>",
        "contract value awarded is not money paid",
    ):
        assert phrase in prompt, phrase


def test_results_in_prose_not_working() -> None:
    """Derived figures are stated as results; the working stays in the
    `calculation` event. Large dollars read as "$2.23 billion" in prose,
    which the answer check matches against the exact tool value."""
    prompt = _rendered()
    assert "show the arithmetic" not in prompt
    for phrase in (
        "State the\n  result in prose",
        "Never write\n  the expression or the working into the answer",
        "Tables keep\n  the exact figures",
    ):
        assert phrase in prompt, phrase


def test_refusal_prose_is_gone() -> None:
    prompt = _rendered().lower()
    for phrase in (
        "say what you tried and stop",
        "out of scope: provincial",
        "ask the user one clarifying question",
        "aren't in the federal corpus",
    ):
        assert phrase not in prompt


def test_warehouse_section_follows_the_flag() -> None:
    assert "raw.rows" not in _rendered()
    on = _rendered(agent_warehouse_tools_enabled=True, eval_row_limit=77)
    assert "raw.rows" in on and "LIMIT 77" in on


def test_prompt_hash_changes_with_the_toolset() -> None:
    a = Settings()
    b = Settings(agent_warehouse_tools_enabled=True)
    _, ha = load_system_prompt(a.agent_prompt_v2_path, a)
    _, hb = load_system_prompt(b.agent_prompt_v2_path, b)
    assert ha != hb
