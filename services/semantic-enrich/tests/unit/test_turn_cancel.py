"""Turn cancellation: a tripped `CancelToken` stops a turn's spend.

No network beyond a local socket and no OpenAI credit: the model is a
scripted fake, and the in-flight abort test points the real SDK client
at a local server that accepts the request and never answers.
"""

from __future__ import annotations

import socket
import threading
import time
from typing import Any

import pytest

from semantic_enrich.clients import turn_cancel
from semantic_enrich.clients.openai import ChatToolCall, RealOpenAIClient, ResponsesResult
from semantic_enrich.clients.turn_cancel import (
    CancellableOpenAIClient,
    CancelToken,
    TurnCancelled,
    abortable_http_client,
    transport_is_abortable,
)
from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_events
from semantic_enrich.core.agent import pipeline, system_guard
from semantic_enrich.core.agent.phases import PipelineDeps
from semantic_enrich.core.agent_cache import ResponseCache
from semantic_enrich.core.agent_request import ChatRequest
from semantic_enrich.core.agent_tracing import run_turn_traced
from tests.integration.conftest import FakeBqClient

# "you"-phrased, so the guard classifier runs beside research on its
# own thread: the path the guard-regression run exercised.
YOU_QUESTION = "what do you have on federal spending on rail safety"
PLAIN_QUESTION = "federal spending on rail safety"


# ── token ──────────────────────────────────────────────────────────


def test_token_trips_once_and_runs_callbacks() -> None:
    token = CancelToken()
    hits: list[str] = []
    unregister = token.on_cancel(lambda: hits.append("a"))
    token.on_cancel(lambda: hits.append("b"))
    unregister()
    assert token.cancel("client_disconnected") is True
    assert token.cancel("again") is False
    assert hits == ["b"]
    assert token.reason == "client_disconnected"
    with pytest.raises(TurnCancelled):
        token.raise_if_cancelled()
    # Registering after the fact runs at once.
    token.on_cancel(lambda: hits.append("late"))
    assert hits == ["b", "late"]


def test_turn_cancelled_escapes_except_exception() -> None:
    # The turn's fail-open and rescue handlers catch Exception; a
    # cancelled turn must go straight past them.
    with pytest.raises(TurnCancelled):
        try:
            raise TurnCancelled("client_disconnected")
        except Exception:  # pragma: no cover - must not catch
            pytest.fail("TurnCancelled was swallowed")


# ── client wrapper ─────────────────────────────────────────────────


class _Inner:
    def __init__(self) -> None:
        self.calls = 0

    def respond(self, **kwargs: Any) -> str:
        self.calls += 1
        token = turn_cancel.current()
        assert token is not None, "token must be bound for the call"
        if kwargs.get("block"):
            # Stand-in for a blocked socket read that the abort ends.
            token.wait(5.0)
            raise ConnectionError("connection aborted")
        return "ok"


def test_wrapper_refuses_calls_after_cancel() -> None:
    inner = _Inner()
    token = CancelToken()
    client = CancellableOpenAIClient(inner, token)
    assert client.respond(model="m") == "ok"
    token.cancel("client_disconnected")
    with pytest.raises(TurnCancelled):
        client.respond(model="m")
    assert inner.calls == 1
    assert turn_cancel.current() is None


def test_wrapper_turns_mid_call_failure_into_cancel() -> None:
    inner = _Inner()
    token = CancelToken()
    client = CancellableOpenAIClient(inner, token)
    threading.Timer(0.1, token.cancel, args=("client_disconnected",)).start()
    with pytest.raises(TurnCancelled):
        client.respond(model="m", block=True)


def test_wrapper_passes_ordinary_errors_through() -> None:
    class Failing:
        def respond(self, **kwargs: Any) -> None:
            raise ValueError("boom")

    with pytest.raises(ValueError):
        CancellableOpenAIClient(Failing(), CancelToken()).respond(model="m")


# ── in-flight abort through the real SDK client ────────────────────


class _SilentServer:
    """Accepts connections, reads the request, never answers. Records
    when each client connection is closed from the client side."""

    def __init__(self) -> None:
        self._sock = socket.socket()
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen()
        self.port = self._sock.getsockname()[1]
        self.requests = 0
        self.request_received = threading.Event()
        self.closed_by_client = threading.Event()
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            threading.Thread(target=self._hold, args=(conn,), daemon=True).start()

    def _hold(self, conn: socket.socket) -> None:
        with conn:
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(65536)
                if not chunk:
                    return
                data += chunk
            self.requests += 1
            self.request_received.set()
            conn.settimeout(10.0)
            try:
                while conn.recv(65536):
                    pass
            except OSError:
                pass
            # recv returned b"" (FIN) or failed: the client hung up.
            self.closed_by_client.set()

    def close(self) -> None:
        self._sock.close()


def test_abortable_transport_is_wired() -> None:
    # Fails if an httpx upgrade moves the private pool hook.
    assert transport_is_abortable(abortable_http_client())
    real = RealOpenAIClient(
        api_key="sk-test", embedding_model="e", request_timeout_s=5, max_retries=1
    )
    assert transport_is_abortable(real._client._client)


def test_cancel_aborts_in_flight_openai_request() -> None:
    server = _SilentServer()
    try:
        real = RealOpenAIClient(
            api_key="sk-test",
            embedding_model="e",
            request_timeout_s=30.0,
            max_retries=1,
            base_url=f"http://127.0.0.1:{server.port}/v1",
        )
        token = CancelToken()
        client = CancellableOpenAIClient(real, token)
        aborted_at: list[float] = []

        def cancel_once_sent() -> None:
            # Trip the token only once the request is on the server:
            # the call is then genuinely in flight.
            if server.request_received.wait(10.0):
                aborted_at.append(time.monotonic())
                token.cancel("client_disconnected")

        threading.Thread(target=cancel_once_sent, daemon=True).start()
        with pytest.raises(TurnCancelled):
            client.respond(model="gpt-test", input="hi", timeout_s=30.0)
        assert aborted_at, "the request never reached the server"
        elapsed = time.monotonic() - aborted_at[0]
        # Ended by the abort, not by the 30 s timeout.
        assert elapsed < 1.0, elapsed
        assert server.requests == 1
        # The server saw the connection close: OpenAI would stop here.
        assert server.closed_by_client.wait(3.0)
    finally:
        server.close()


# ── the turn ───────────────────────────────────────────────────────


class _ScriptedModel:
    """Guard calls answer at once; research calls ask for a `calculate`
    tool call until the script runs out, then answer. `hold` makes
    research calls block like a slow reasoning call until aborted."""

    def __init__(self, *, research_rounds: int = 6, hold: bool = False) -> None:
        self.research_rounds = research_rounds
        self.hold = hold
        self.research_calls: list[float] = []
        self.guard_calls = 0
        self.call_started = threading.Event()
        self._lock = threading.Lock()

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [[0.0] * 1536 for _ in texts]

    def respond(self, **kwargs: Any) -> ResponsesResult:
        if kwargs.get("text_format") is not None:
            with self._lock:
                self.guard_calls += 1
            return ResponsesResult(
                response_id="g", text='{"about_system": false}', tool_calls=[],
                tokens_in=10, tokens_out=2, status="completed",
            )
        with self._lock:
            self.research_calls.append(time.monotonic())
            n = len(self.research_calls)
        self.call_started.set()
        if self.hold:
            token = turn_cancel.current()
            if token is not None and token.wait(5.0):
                raise ConnectionError("aborted")
        else:
            time.sleep(0.05)
        if n <= self.research_rounds:
            return ResponsesResult(
                response_id=f"r{n}", text="",
                tool_calls=[ChatToolCall(id=f"c{n}", name="calculate", arguments={"expression": "1+1"})],
                tokens_in=1000, tokens_out=100, status="completed",
            )
        return ResponsesResult(
            response_id=f"r{n}", text="Two. [Statistics Canada](https://www150.statcan.gc.ca/x)",
            tool_calls=[], tokens_in=1000, tokens_out=100, status="completed",
        )


def _deps(model: _ScriptedModel) -> PipelineDeps:
    settings = Settings(
        gcp_project_id="proj",
        openai_api_key="sk-test",  # type: ignore[arg-type]
        agent_cache_replay_delay_ms=0,
        agent_trace_sessions=False,
    )
    return PipelineDeps(
        bq=FakeBqClient(),
        openai_client=model,  # type: ignore[arg-type]
        settings=settings,
        system_prompt="sys",
        prompt_hash="h",
        cache=ResponseCache(max_entries=10, max_value_bytes=1_000_000, ttl_seconds=60),
        snapshot_hash_provider=lambda: "snap",
        triage=system_guard.SystemGuard(settings),
    )


def _turn(model: _ScriptedModel, question: str, token: CancelToken | None) -> Any:
    return run_turn_traced(
        request=ChatRequest(conversation_id="c", question=question, history=[]),
        deps=_deps(model),
        run_turn_fn=pipeline.run_turn,
        loop_impl="v2",
        cancel=token,
    )


def _calls_settle(model: _ScriptedModel, wait_s: float = 1.0) -> int:
    time.sleep(wait_s)
    return len(model.research_calls)


@pytest.mark.parametrize("question", [YOU_QUESTION, PLAIN_QUESTION])
def test_uncancelled_turn_runs_to_done(question: str) -> None:
    model = _ScriptedModel(research_rounds=2)
    events = list(_turn(model, question, CancelToken()))
    assert isinstance(events[-1], agent_events.Done)
    # Two tool rounds, the answer, and whatever the citation pass adds.
    assert len(model.research_calls) >= 3


def test_cancel_between_events_stops_model_and_tool_calls() -> None:
    # Research on the consuming thread (no guard classifier), so the
    # cancel lands exactly between the model's reply and its tool call.
    # The beside-guard path is covered by the in-flight test below.
    model = _ScriptedModel(research_rounds=6)
    token = CancelToken()
    turn = _turn(model, PLAIN_QUESTION, token)
    tools_run = 0
    seen: list[agent_events.AgentEvent] = []
    with pytest.raises(TurnCancelled):
        for event in turn:
            seen.append(event)
            if isinstance(event, agent_events.ToolResult):
                tools_run += 1
            if isinstance(event, agent_events.CostUpdate) and not token.cancelled:
                token.cancel("client_disconnected")
                calls_at_cancel = len(model.research_calls)
    # The turn's last word is a final meter reading (spend so far).
    assert isinstance(seen[-1], agent_events.CostUpdate)
    assert seen[-1].dollars_spent > 0
    # The model asked for a tool in that call; it did not run, and no
    # later model call started.
    assert tools_run == 0
    assert _calls_settle(model) == calls_at_cancel == 1


def test_cancel_aborts_in_flight_research_beside_guard() -> None:
    # The research worker thread beside the guard used to keep pumping
    # model and tool rounds into an unread queue after the client left.
    model = _ScriptedModel(research_rounds=6, hold=True)
    token = CancelToken()
    turn = _turn(model, YOU_QUESTION, token)
    seen: list[str] = []

    def consume() -> None:
        try:
            for event in turn:
                seen.append(event.event_type)
        except TurnCancelled:
            seen.append("cancelled")

    worker = threading.Thread(target=consume, daemon=True)
    worker.start()
    assert model.call_started.wait(2.0)
    token.cancel("client_disconnected")
    worker.join(3.0)
    assert not worker.is_alive()
    assert seen[-1] == "cancelled"
    assert "done" not in seen
    assert _calls_settle(model) == 1


def test_cancelled_turn_is_not_cached() -> None:
    model = _ScriptedModel(research_rounds=1)
    deps = _deps(model)
    token = CancelToken()
    request = ChatRequest(conversation_id="c", question=PLAIN_QUESTION, history=[])
    turn = run_turn_traced(
        request=request, deps=deps, run_turn_fn=pipeline.run_turn, loop_impl="v2", cancel=token
    )
    with pytest.raises(TurnCancelled):
        for event in turn:
            if isinstance(event, agent_events.CostUpdate):
                token.cancel("client_disconnected")
    # Asking again runs a fresh turn (nothing partial was stored).
    again = list(
        run_turn_traced(request=request, deps=deps, run_turn_fn=pipeline.run_turn, loop_impl="v2")
    )
    assert isinstance(again[0], agent_events.PhaseStart)
    assert not any(isinstance(e, agent_events.CacheHit) for e in again)
    assert isinstance(again[-1], agent_events.Done)
