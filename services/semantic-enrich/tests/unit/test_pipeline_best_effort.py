"""The best-effort pipeline end to end with scripted model calls:
guard -> research (Responses API) -> answer check."""

from __future__ import annotations

from typing import Any

from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_events
from semantic_enrich.core.agent import system_guard
from semantic_enrich.core.agent.phases import PipelineDeps
from semantic_enrich.core.agent.pipeline import run_turn_collected
from semantic_enrich.core.agent_cache import ResponseCache
from semantic_enrich.core.agent_request import ChatRequest
from tests.integration.conftest import FakeBqClient
from tests.integration.openai_fakes import FakeOpenAIClient

URL = "https://www.ontario.ca/page/minimum-wage"


def _deps(openai: FakeOpenAIClient, **overrides: Any) -> PipelineDeps:
    settings = Settings(
        gcp_project_id="proj",
        openai_api_key="sk-test",  # type: ignore[arg-type]
        agent_cache_replay_delay_ms=0,
        agent_trace_sessions=False,
        **overrides,
    )
    return PipelineDeps(
        bq=FakeBqClient(),
        openai_client=openai,
        settings=settings,
        system_prompt="sys",
        prompt_hash="h",
        cache=ResponseCache(max_entries=10, max_value_bytes=1_000_000, ttl_seconds=60),
        snapshot_hash_provider=lambda: "snap",
        triage=system_guard.SystemGuard(settings),
    )


def _ask(deps: PipelineDeps, q: str) -> Any:
    return run_turn_collected(request=ChatRequest(conversation_id="c", question=q, history=[]), deps=deps)


WEB_CALL = {
    "tool_calls": [
        {"id": "w1", "name": "search_government_web", "arguments": {"query": "ontario minimum wage"}}
    ]
}
WEB_RESULT = {
    "json": {
        "summary": "Ontario's general minimum wage is $17.60 an hour.",
        "findings": [
            {
                "fact": "General minimum wage $17.60/hour from October 1, 2025",
                "url": URL,
                "title": "Minimum wage | ontario.ca",
                "quote": "The general minimum wage is $17.60 per hour.",
                "published": "2025-10-01",
            },
            {
                "fact": "x",
                "url": "https://en.wikipedia.org/wiki/Ontario",
                "title": "w",
                "quote": "q",
                "published": "",
            },
        ],
    },
    "output": [{"type": "web_search_call", "action": {"sources": [{"url": URL}]}}],
    "web_search_calls": 1,
}


def _types(outcome: Any) -> list[str]:
    return [e.event_type for e in outcome.events]


def test_system_question_is_the_only_refusal() -> None:
    fake = FakeOpenAIClient()
    out = _ask(_deps(fake), "what model are you?")
    assert out.final_message == system_guard.BLOCK_MESSAGE
    assert fake.respond_calls == []
    assert _types(out)[-1] == "done"


def test_web_answer_keeps_gov_link_drops_others_and_adds_coverage() -> None:
    fake = FakeOpenAIClient(
        chat_script=[
            WEB_CALL,
            WEB_RESULT,
            {
                "content": f"Ontario's minimum wage is $17.60 an hour [Ontario]({URL}) per [wiki](https://en.wikipedia.org/wiki/Ontario)."
            },
        ]
    )
    out = _ask(_deps(fake), "ontario minimum wage?")
    assert f"[Ontario]({URL})" in out.final_message
    assert "wikipedia" not in out.final_message
    assert "_Coverage: [Minimum wage | ontario.ca]" in out.final_message
    # The non-government finding never reached the research model.
    tool_out = fake.respond_calls[2]["input"][0]["output"]
    assert "wikipedia" not in tool_out
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[1]["previous_response_id"] == "resp_1"
    assert any(t["name"] == "search_government_web" for t in research[0]["tools"])
    assert not any(t["name"] == "run_sql" for t in research[0]["tools"])
    check = next(e for e in out.events if isinstance(e, agent_events.AnswerCheck))
    assert check.citations >= 1 and check.links_stripped == ["https://en.wikipedia.org/wiki/Ontario"]
    rec = next(e for e in out.events if isinstance(e, agent_events.TurnRecordEvent))
    assert rec.record["outcome"] == "answered"
    assert out.dollars_spent > 0


def test_answer_without_gov_citation_forces_one_web_search() -> None:
    fake = FakeOpenAIClient(
        chat_script=[
            {"content": "It is about $17 an hour."},  # memory, no citation
            WEB_CALL,
            WEB_RESULT,
            {"content": f"It is $17.60 an hour [Ontario]({URL})."},
        ]
    )
    out = _ask(_deps(fake), "ontario minimum wage?")
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[1]["tool_choice"] == {"type": "function", "name": "search_government_web"}
    assert "$17.60" in out.final_message and URL in out.final_message


def test_unsupported_number_gets_one_repair_then_drop() -> None:
    fake = FakeOpenAIClient(
        chat_script=[
            WEB_CALL,
            WEB_RESULT,
            {"content": f"It is $17.60 an hour [Ontario]({URL}). It rose 9.9% last year."},
            {"content": f"It is $17.60 an hour [Ontario]({URL}). It rose 9.9% last year."},
        ]
    )
    out = _ask(_deps(fake), "ontario minimum wage?")
    assert "9.9%" not in out.final_message and "$17.60" in out.final_message
    check = next(e for e in out.events if isinstance(e, agent_events.AnswerCheck))
    assert check.repaired and check.sentences_dropped == 1 and check.unsupported_numbers == ["9.9%"]


def test_budget_forces_an_answer_without_tools() -> None:
    calc = {
        "tool_calls": [
            {"name": "calculate", "arguments": {"expressions": [{"label": "a", "expression": "1+1"}]}}
        ]
    }
    fake = FakeOpenAIClient(chat_script=[calc, calc, {"content": "Two."}])
    out = _ask(_deps(fake, agent_max_tool_calls=1), "1+1 per the government?")
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[1]["tool_choice"] == "none"
    assert any(isinstance(e, agent_events.BudgetExceeded) for e in out.events)
    assert _types(out)[-1] == "done"


def test_dollar_cap_forces_an_answer() -> None:
    fake = FakeOpenAIClient(chat_script=[WEB_CALL, WEB_RESULT, {"content": f"$17.60 [O]({URL})."}])
    out = _ask(_deps(fake, agent_max_turn_dollars=0.000001), "ontario minimum wage?")
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[-1]["tool_choice"] == "none"
    ev = next(e for e in out.events if isinstance(e, agent_events.BudgetExceeded))
    assert ev.which == "dollars"
    assert "$17.60" in out.final_message


def test_uncited_answer_with_gov_sources_in_hand_gets_links_not_a_search() -> None:
    fake = FakeOpenAIClient(
        chat_script=[
            WEB_CALL,
            WEB_RESULT,
            {"content": "It is $17.60 an hour."},
            {"content": f"It is $17.60 an hour [Ontario]({URL})."},
        ]
    )
    out = _ask(_deps(fake), "ontario minimum wage?")
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[-1]["tool_choice"] == "none"
    assert URL in out.final_message


def test_soft_deadline_forces_a_low_effort_wrap_up() -> None:
    fake = FakeOpenAIClient(chat_script=[WEB_CALL, WEB_RESULT, {"content": f"$17.60 [O]({URL})."}])
    out = _ask(_deps(fake, agent_research_soft_seconds=0.0), "ontario minimum wage?")
    research = [c for c in fake.respond_calls if c["model"] == "gpt-5.4"]
    assert research[-1]["tool_choice"] == "none" and research[-1]["reasoning_effort"] == "low"
    assert "$17.60" in out.final_message
    started = [e for e in out.events if isinstance(e, agent_events.ToolStarted)]
    assert started and started[0].label.startswith("Searching government websites")


def test_empty_wrap_up_falls_back_to_the_sources_read() -> None:
    fake = FakeOpenAIClient(chat_script=[WEB_CALL, WEB_RESULT, {"content": ""}])
    out = _ask(_deps(fake, agent_research_soft_seconds=0.0), "ontario minimum wage?")
    assert "ran out of time" in out.final_message and URL in out.final_message
    assert not any(isinstance(e, agent_events.ErrorEvent) for e in out.events)
