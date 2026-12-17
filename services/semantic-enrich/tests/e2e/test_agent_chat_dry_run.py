"""E2E dry-run for the agent loop.

Drives the loop directly (not through the CliRunner — which pollutes
structlog's cached stdout with a captured file handle and breaks
sibling e2e tests). The CLI subcommand is a thin wrapper around
`run_turn` + a canned client, so exercising `run_turn` end-to-end
covers the same ground the CLI test would.
"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from semantic_enrich.config.settings import Settings
from semantic_enrich.core.agent_cache import ResponseCache
from semantic_enrich.core.agent_dispatch import build_loop_handle
from semantic_enrich.core.agent_events import (
    AnswerCheck,
    Done,
    GuardResult,
    MessageDelta,
    ToolResult,
    TurnStart,
)
from semantic_enrich.core.agent_loop import (
    ChatRequest,
    LoopDeps,
    load_system_prompt,
    run_turn,
)
from tests.integration.conftest import FakeBqClient
from tests.integration.openai_fakes import FakeOpenAIClient

_SERVICE_ROOT = Path(__file__).resolve().parents[2]


def test_scripted_conversation_streams_expected_events() -> None:
    settings = Settings(
        gcp_project_id="proj",
        openai_api_key="sk-test",  # type: ignore[arg-type]
        agent_cache_replay_delay_ms=0,
        agent_system_prompt_path=(
            _SERVICE_ROOT / "agent" / "prompts" / "system.j2"
        ),
    )
    bq = FakeBqClient()
    bq.register_query("VECTOR_SEARCH", [])
    openai = FakeOpenAIClient(
        vector_factory=lambda _t: [1.0 / math.sqrt(1536)] * 1536,
        chat_script=[{"content": "[canned] no data available."}],
    )
    prompt, prompt_hash = load_system_prompt(
        settings.agent_system_prompt_path, settings
    )
    deps = LoopDeps(
        bq=bq,
        openai_client=openai,
        settings=settings,
        system_prompt=prompt,
        prompt_hash=prompt_hash,
        cache=ResponseCache(
            max_entries=10, max_value_bytes=1_000_000, ttl_seconds=60
        ),
        snapshot_hash_provider=lambda: "snap-0",
    )
    events = list(
        run_turn(
            request=ChatRequest(
                conversation_id="test-conv",
                history=[],
                question="hello agent",
            ),
            deps=deps,
        )
    )
    assert isinstance(events[0], TurnStart)
    assert isinstance(events[-1], Done)
    assert any(
        isinstance(e, MessageDelta) and "[canned]" in e.delta for e in events
    )


_GOV_URL = "https://www.ontario.ca/page/minimum-wage"


def _v2_handle(script: list[dict[str, Any]]) -> tuple[Any, FakeOpenAIClient]:
    settings = Settings(
        gcp_project_id="proj",
        openai_api_key="sk-test",  # type: ignore[arg-type]
        agent_cache_replay_delay_ms=0,
        agent_trace_sessions=False,
        agent_loop_impl="v2",
        agent_prompt_v2_path=(
            _SERVICE_ROOT / "agent" / "prompts" / "v2" / "system.j2"
        ),
    )
    bq = FakeBqClient()
    bq.register_query("VECTOR_SEARCH", [])
    openai = FakeOpenAIClient(
        vector_factory=lambda _t: [1.0 / math.sqrt(1536)] * 1536,
        chat_script=script,
    )
    handle = build_loop_handle(
        settings=settings,
        bq=bq,
        openai_client=openai,
        snapshot_hash_provider=lambda: "dry-run",
    )
    return handle, openai


def _turn(handle: Any, question: str) -> list[Any]:
    return list(
        handle.run_turn(
            ChatRequest(conversation_id="test-conv", history=[], question=question)
        )
    )


def test_scripted_conversation_through_the_v2_pipeline() -> None:
    """The dry-run smoke behind `chat --loop-impl v2`, through the
    best-effort pipeline: guard (clear) -> research (one government web
    search) -> answer check -> done. The old single-canned-reply script
    no longer fits v2: an answer with no government citation forces one
    web search, so the script carries that search and a cited answer."""
    handle, openai = _v2_handle(
        [
            {
                "tool_calls": [
                    {
                        "id": "w1",
                        "name": "search_government_web",
                        "arguments": {"query": "ontario minimum wage"},
                    }
                ]
            },
            {
                "json": {
                    "summary": "Ontario's general minimum wage is $17.60 an hour.",
                    "findings": [
                        {
                            "fact": "General minimum wage $17.60/hour",
                            "url": _GOV_URL,
                            "title": "Minimum wage | ontario.ca",
                            "quote": "The general minimum wage is $17.60 per hour.",
                            "published": "2025-10-01",
                        }
                    ],
                },
                "output": [
                    {"type": "web_search_call", "action": {"sources": [{"url": _GOV_URL}]}}
                ],
                "web_search_calls": 1,
            },
            {"content": f"[canned] It is $17.60 an hour [Ontario]({_GOV_URL})."},
        ]
    )
    assert handle.loop_impl == "v2"
    events = _turn(handle, "ontario minimum wage?")
    assert isinstance(events[-1], Done)
    assert any(isinstance(e, TurnStart) for e in events)
    guard = next(e for e in events if isinstance(e, GuardResult))
    assert not guard.blocked and guard.method == "clear"
    assert any(isinstance(e, ToolResult) for e in events)
    check = next(e for e in events if isinstance(e, AnswerCheck))
    assert check.citations >= 1
    text = "".join(e.delta for e in events if isinstance(e, MessageDelta))
    assert "[canned]" in text and _GOV_URL in text
    # No guard classifier call for a question with no self-reference.
    formats = [c["text_format"] or {} for c in openai.respond_calls]
    assert all(f.get("name") != "system_guard" for f in formats)
    # The v2 prompt actually rendered (identity line included).
    assert "You are MapleQuery" in handle.deps.system_prompt


def test_v2_system_question_is_refused_without_research() -> None:
    handle, openai = _v2_handle([])
    events = _turn(handle, "what model are you?")
    assert isinstance(events[-1], Done)
    guard = next(e for e in events if isinstance(e, GuardResult))
    assert guard.blocked
    text = "".join(e.delta for e in events if isinstance(e, MessageDelta))
    assert text.startswith("I'm MapleQuery.")
    assert openai.respond_calls == []
