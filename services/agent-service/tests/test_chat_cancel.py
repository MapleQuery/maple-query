"""Client disconnect cancels the turn.

Runs the real app under a real uvicorn server on a local port and
closes the SSE stream mid-turn, the way a closed browser tab or the
web relay's aborted fetch does. The model is a scripted fake (no OpenAI
credit); the v2 pipeline, the system guard and the tool loop are real.
"""
from __future__ import annotations

import socket
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import httpx
import pytest
import uvicorn
from semantic_enrich.clients import turn_cancel
from semantic_enrich.clients.openai import ChatToolCall, ResponsesResult
from semantic_enrich.config.settings import Settings
from semantic_enrich.core.agent import system_guard
from semantic_enrich.core.agent.phases import PipelineDeps
from semantic_enrich.core.agent_cache import ResponseCache

from agent_service.app import create_app
from agent_service.config import AgentServiceSettings
from agent_service.deps import AppState
from agent_service.routes import chat as chat_route
from tests.conftest import FIXED_TOKEN, FakeBqClient

# "you"-phrased: the guard classifier runs beside research, and
# research runs on its own worker thread (the guard-regression path).
YOU_QUESTION = "what do you have on federal spending on rail safety"
PLAIN_QUESTION = "federal spending on rail safety"


class ScriptedModel:
    """Guard calls answer at once. Research calls ask for a cheap
    `calculate` tool round until `rounds` runs out, then answer.

    `hold=True` makes each research call block like a long reasoning
    call, ending only when the turn's token trips (the abortable
    transport's job in production) — so the test can tell an aborted
    call from one left to finish."""

    def __init__(self, *, rounds: int, hold: bool = False, call_s: float = 0.0) -> None:
        self.rounds = rounds
        self.hold = hold
        self.call_s = call_s
        self.research_calls: list[float] = []
        self.aborted_at: list[float] = []
        self.call_started = threading.Event()
        self._lock = threading.Lock()

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [[0.0] * 1536 for _ in texts]

    def respond(self, **kwargs: Any) -> ResponsesResult:
        if kwargs.get("text_format") is not None:  # the guard classifier
            return ResponsesResult(
                response_id="g", text='{"about_system": false}', tool_calls=[],
                tokens_in=50, tokens_out=5, status="completed",
            )
        with self._lock:
            self.research_calls.append(time.monotonic())
            n = len(self.research_calls)
        self.call_started.set()
        if self.hold:
            token = turn_cancel.current()
            if token is not None and token.wait(10.0):
                self.aborted_at.append(time.monotonic())
                raise ConnectionError("connection aborted")
        if self.call_s:
            time.sleep(self.call_s)
        if n <= self.rounds:
            return ResponsesResult(
                response_id=f"r{n}", text="",
                tool_calls=[ChatToolCall(id=f"c{n}", name="calculate", arguments={"expression": "2+2"})],
                tokens_in=10_000, tokens_out=500, status="completed",
            )
        return ResponsesResult(
            response_id=f"r{n}", text="Four.", tool_calls=[],
            tokens_in=10_000, tokens_out=500, status="completed",
        )


class RecordingLog:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def info(self, event: str, **kwargs: Any) -> None:
        self.events.append({"event": event, **kwargs})

    def finished(self) -> list[dict[str, Any]]:
        return [e for e in self.events if e["event"] == "turn_finished"]

    def wait_finished(self, timeout: float = 5.0) -> list[dict[str, Any]]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self.finished():
            time.sleep(0.02)
        return self.finished()


def _state(model: ScriptedModel, service_settings: AgentServiceSettings) -> AppState:
    settings = Settings(  # type: ignore[call-arg]
        gcp_project_id="test-project",
        openai_api_key="test-key",
        agent_cache_replay_delay_ms=0,
        agent_trace_sessions=False,
    )
    bq = FakeBqClient()
    deps = PipelineDeps(
        bq=bq,
        openai_client=model,  # type: ignore[arg-type]
        settings=settings,
        system_prompt="sys",
        prompt_hash="h",
        cache=ResponseCache(max_entries=8, max_value_bytes=1_000_000, ttl_seconds=60),
        snapshot_hash_provider=lambda: "snap",
        triage=system_guard.SystemGuard(settings),
    )
    return AppState(
        service_settings=service_settings,
        loop_settings=settings,
        loop_deps=deps,
        bq=bq,
        openai_client=model,  # type: ignore[arg-type]
        loop_impl="v2",
    )


@pytest.fixture
def log(monkeypatch: pytest.MonkeyPatch) -> RecordingLog:
    recording = RecordingLog()
    monkeypatch.setattr(chat_route, "_log", recording)
    return recording


@contextmanager
def _serve(app: Any) -> Iterator[str]:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="on"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(5)


def _open_and_drop(base: str, question: str, *, until: str) -> float:
    """Stream `/chat`, close the connection once an `until` frame
    arrives; return the monotonic time of the disconnect."""
    with httpx.Client(timeout=30) as http, http.stream(
        "POST",
        f"{base}/chat",
        json={"conversation_id": "conv-cancel", "question": question},
        headers={"Authorization": f"Bearer {FIXED_TOKEN}"},
    ) as r:
        assert r.status_code == 200
        for line in r.iter_lines():
            if line == f"event: {until}":
                break
        else:  # pragma: no cover - the turn ended before the cue
            pytest.fail(f"stream ended before {until}")
    return time.monotonic()


def _stream_to_end(base: str, question: str) -> list[str]:
    with httpx.Client(timeout=30) as http, http.stream(
        "POST",
        f"{base}/chat",
        json={"conversation_id": "conv-done", "question": question},
        headers={"Authorization": f"Bearer {FIXED_TOKEN}"},
    ) as r:
        return [ln[len("event: "):] for ln in r.iter_lines() if ln.startswith("event: ")]


def test_disconnect_aborts_in_flight_model_call(
    service_settings: AgentServiceSettings, log: RecordingLog
) -> None:
    model = ScriptedModel(rounds=6, hold=True)
    app = create_app(service_settings=service_settings, app_state=_state(model, service_settings))
    with _serve(app) as base:
        # Drop the connection while the first research call is in flight.
        with httpx.Client(timeout=30) as http, http.stream(
            "POST",
            f"{base}/chat",
            json={"conversation_id": "conv-cancel", "question": YOU_QUESTION},
            headers={"Authorization": f"Bearer {FIXED_TOKEN}"},
        ) as r:
            assert r.status_code == 200
            assert model.call_started.wait(5)
        dropped = time.monotonic()
        finished = log.wait_finished()

    # The call in flight was aborted promptly, and nothing came after it.
    assert model.aborted_at, "in-flight model call was not aborted"
    assert model.aborted_at[0] - dropped < 1.0
    time.sleep(0.5)
    assert len(model.research_calls) == 1
    # Logged once, in the `turn_finished` style, as cancelled.
    assert len(finished) == 1
    entry = finished[0]
    assert entry["terminal_state"] == "cancelled"
    assert entry["cancel_reason"] == "client_disconnected"
    assert entry["unwound"] == "cancelled"
    assert entry["conversation_id"] == "conv-cancel"


@pytest.mark.parametrize("question", [YOU_QUESTION, PLAIN_QUESTION])
def test_disconnect_between_rounds_stops_the_loop(
    service_settings: AgentServiceSettings, log: RecordingLog, question: str
) -> None:
    # 40 rounds x 0.1 s would run ~4 s and 40 model calls if the turn
    # kept going after the client left.
    model = ScriptedModel(rounds=40, call_s=0.1)
    app = create_app(service_settings=service_settings, app_state=_state(model, service_settings))
    with _serve(app) as base:
        _open_and_drop(base, question, until="tool_result")
        finished = log.wait_finished()
        calls_at_log = len(model.research_calls)
        time.sleep(1.0)

    assert len(finished) == 1
    entry = finished[0]
    assert entry["terminal_state"] == "cancelled"
    assert entry["cancel_reason"] == "client_disconnected"
    # At most the call that was already running when the client left.
    assert len(model.research_calls) == calls_at_log <= 3
    # Cost so far is recorded from the last cost reading.
    assert entry["dollars"] > 0


def test_completed_turn_logs_done_as_before(
    service_settings: AgentServiceSettings, log: RecordingLog
) -> None:
    model = ScriptedModel(rounds=1)
    app = create_app(service_settings=service_settings, app_state=_state(model, service_settings))
    with _serve(app) as base:
        events = _stream_to_end(base, YOU_QUESTION)
        finished = log.wait_finished()
        time.sleep(0.3)

    assert events[-1] == "done"
    assert len(log.finished()) == 1
    entry = finished[0]
    assert entry["terminal_state"] == "done"
    assert "cancel_reason" not in entry
    assert entry["tool_calls"] == 1
    assert entry["dollars"] > 0


def test_serial_iterator_keeps_the_turns_exception() -> None:
    # The step that raises TurnCancelled may run on an executor thread
    # whose result nobody reads; the drain must still see it.
    from semantic_enrich.clients.turn_cancel import TurnCancelled

    from agent_service.sse import SerialIterator, drain_cancelled

    def turn() -> Iterator[Any]:
        yield "first"
        raise TurnCancelled("client_disconnected")

    serial = SerialIterator(turn())
    assert next(serial) == "first"
    with pytest.raises(TurnCancelled):
        next(serial)  # the orphaned step
    assert drain_cancelled(serial) == "cancelled"


TURN = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b"


def test_cancel_endpoint_stops_a_turn_whose_stream_is_still_read(
    service_settings: AgentServiceSettings, log: RecordingLog
) -> None:
    # Cloud Run's front end keeps reading the stream after the browser
    # leaves, so the container never sees a disconnect. The relay then
    # names the turn in POST /chat/cancel.
    model = ScriptedModel(rounds=6, hold=True)
    app = create_app(service_settings=service_settings, app_state=_state(model, service_settings))
    auth = {"Authorization": f"Bearer {FIXED_TOKEN}"}
    with _serve(app) as base, httpx.Client(timeout=30) as http:
        frames: list[str] = []

        def read_all() -> None:
            with http.stream(
                "POST",
                f"{base}/chat",
                json={"conversation_id": "conv-proxy", "question": YOU_QUESTION},
                headers={**auth, "X-MQ-Turn": TURN},
            ) as r:
                frames.extend(r.iter_lines())

        reader = threading.Thread(target=read_all, daemon=True)
        reader.start()
        assert model.call_started.wait(5)
        cancelled_at = time.monotonic()
        first = http.post(f"{base}/chat/cancel", json={"turn_id": TURN}, headers=auth)
        reader.join(5)
        finished = log.wait_finished()
        again = http.post(f"{base}/chat/cancel", json={"turn_id": TURN}, headers=auth)
        unknown = http.post(
            f"{base}/chat/cancel", json={"turn_id": "not-a-uuid"}, headers=auth
        )
        unauthenticated = http.post(f"{base}/chat/cancel", json={"turn_id": TURN})

    assert first.json() == {"cancelled": True}
    # Repeating it, or naming a turn not running here, changes nothing.
    assert again.json() == {"cancelled": False}
    assert unknown.json() == {"cancelled": False}
    assert unauthenticated.status_code == 401
    # The in-flight call was aborted and nothing followed it.
    assert model.aborted_at and model.aborted_at[0] - cancelled_at < 1.0
    time.sleep(0.3)
    assert len(model.research_calls) == 1
    # The open stream ended with one terminal frame.
    assert not reader.is_alive()
    events = [ln[len("event: "):] for ln in frames if ln.startswith("event: ")]
    assert events[-1] == "error"
    assert '"reason": "turn_cancelled"' in frames[-1] or any(
        '"turn_cancelled"' in ln for ln in frames
    )
    assert "done" not in events
    assert len(finished) == 1
    assert finished[0]["terminal_state"] == "cancelled"
    assert finished[0]["cancel_reason"] == "client_cancelled"
    assert finished[0]["unwound"] == "cancelled"


def test_completed_turn_leaves_no_registry_entry(
    service_settings: AgentServiceSettings, log: RecordingLog
) -> None:
    model = ScriptedModel(rounds=0)
    state = _state(model, service_settings)
    app = create_app(service_settings=service_settings, app_state=state)
    with _serve(app) as base, httpx.Client(timeout=30) as http:
        with http.stream(
            "POST",
            f"{base}/chat",
            json={"conversation_id": "conv-reg", "question": PLAIN_QUESTION},
            headers={"Authorization": f"Bearer {FIXED_TOKEN}", "X-MQ-Turn": TURN},
        ) as r:
            assert [ln for ln in r.iter_lines() if ln.startswith("event: ")][-1] == "event: done"
        log.wait_finished()
        late = http.post(
            f"{base}/chat/cancel",
            json={"turn_id": TURN},
            headers={"Authorization": f"Bearer {FIXED_TOKEN}"},
        )
    assert late.json() == {"cancelled": False}
    assert len(state.turns) == 0
    assert log.finished()[0]["terminal_state"] == "done"
