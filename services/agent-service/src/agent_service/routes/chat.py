"""`POST /chat` — SSE-framed agent turn.

Delegates the whole turn to the flag-selected loop via
`AppState.run_turn`; the route only marshals the request body, wraps
the sync event iterator into an async byte stream, and slaps the
SSE-required response headers on the way out.

A turn whose client goes away is cancelled, by either of two signals:

- the response closes without the stream completing (a direct client
  disconnect; uvicorn sees it, Cloud Run's HTTP/1.1 front end does not
  pass it on), or
- `POST /chat/cancel` names the turn: the web relay sends it when the
  browser leaves, with the `X-MQ-Turn` id it put on the `/chat` request.

Either trips the turn's `CancelToken`; a background thread lets the
turn unwind, and one `turn_finished` line is logged with
`terminal_state="cancelled"` and the cost so far.
"""
from __future__ import annotations

import threading
import time
from typing import Any

import structlog
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from semantic_enrich.clients.turn_cancel import CancelToken
from semantic_enrich.core.agent_events import (
    CostUpdate,
    Done,
    ErrorEvent,
    ToolResult,
)
from semantic_enrich.core.agent_request import ChatRequest
from starlette.concurrency import run_in_threadpool

from agent_service.auth import BearerAuth
from agent_service.deps import AppState, get_app_state
from agent_service.sse import (
    SerialIterator,
    StreamState,
    TurnStreamingResponse,
    drain_cancelled,
    sse_stream,
)
from agent_service.telemetry import (
    TURN_HEADER,
    USER_HEADER,
    capture,
    parse_turn_header,
    parse_user_header,
)

router = APIRouter()
_log = structlog.get_logger("agent_service.routes.chat")


class ChatBody(BaseModel):
    """`POST /chat` request body. Fields match 5.1 §6 verbatim.

    `history` is treated as opaque to Pydantic — the loop's
    `agent_history.validate` runs the structural checks before the model
    ever sees it, and rejects malformed shapes as an `error` SSE event.
    """

    conversation_id: str = Field(..., min_length=1, max_length=64)
    question: str = Field(..., min_length=1)
    history: list[dict[str, Any]] = Field(default_factory=list)
    # Client-persisted turn memory. Wire shape settled ahead of the
    # phase that consumes it; accepted and ignored by both loops.
    turn_records: list[dict[str, Any]] = Field(default_factory=list)
    # Optional package scope for an exploration turn. Untrusted and
    # validated inside the loop (`agent.scope.sanitize`), so the only
    # job here is a crude length bound — a malformed scope must degrade
    # to an unscoped turn, never to a 422.
    scope_package_ids: list[str] = Field(default_factory=list, max_length=16)
    # Skip the replay-cache lookup; the eval runner sets it so a repeated
    # question measures the agent, not the cache.
    bypass_cache: bool = False


@router.post("/chat", dependencies=[BearerAuth])
async def chat(
    body: ChatBody,
    request: Request,
    state: AppState = Depends(get_app_state),
) -> TurnStreamingResponse:
    chat_request = ChatRequest(
        conversation_id=body.conversation_id,
        history=body.history,
        question=body.question,
        turn_records=body.turn_records,
        scope_package_ids=tuple(body.scope_package_ids),
        bypass_cache=body.bypass_cache,
    )

    # Session-span parent lookup is a no-op (None) when tracing is off;
    # the traced driver then degrades to a plain `run_turn` passthrough.
    # On a cache miss the lookup can make a blocking Braintrust
    # project-id resolution, so it runs on a worker thread rather than
    # the event loop — the same off-loop treatment the turn-span export
    # already gets through `sse_stream`.
    session_parent = await run_in_threadpool(
        state.session_spans.get_or_create, body.conversation_id
    )
    # Tripped when the client goes away before the turn ends: the turn
    # then starts no new model or tool call, the OpenAI call in flight
    # is aborted, and the turn unwinds (see `clients.turn_cancel`).
    cancel = CancelToken()
    # The relay's id for this request, so `POST /chat/cancel` can find
    # the turn. Absent for direct callers (CLI, eval): disconnect only.
    turn_id = parse_turn_header(request.headers.get(TURN_HEADER))
    if turn_id is not None:
        state.turns.register(turn_id, cancel)
    events = state.run_turn(
        chat_request, session_parent=session_parent, cancel=cancel
    )
    # Signed-in app user, for analytics and logs only. Deliberately not
    # passed into `ChatRequest`: the turn pipeline behaves the same with
    # or without it, and it never reaches a prompt or a trace.
    user_id = parse_user_header(request.headers.get(USER_HEADER))

    started = time.monotonic()
    tool_calls_total = 0
    tool_results_seen = 0
    dollars_total = 0.0
    dollars_so_far = 0.0
    terminal_state = "unknown"
    logged = threading.Lock()
    draining = threading.Lock()

    def _observe(chunk_iter: Any) -> Any:
        """Wrap the loop iterator so the route can log a single
        `turn_finished` event: after the SSE stream drains, or after a
        cancelled turn unwinds. Cost so far comes from the cumulative
        `cost_update` readings until `done` gives the final figure."""
        nonlocal tool_calls_total, tool_results_seen, dollars_total
        nonlocal dollars_so_far, terminal_state
        for event in chunk_iter:
            if isinstance(event, Done):
                tool_calls_total = event.total_tool_calls
                dollars_total = event.total_dollars
                dollars_so_far = event.total_dollars
                terminal_state = "done"
            elif isinstance(event, CostUpdate):
                dollars_so_far = event.dollars_spent
            elif isinstance(event, ToolResult):
                tool_results_seen += 1
            elif isinstance(event, ErrorEvent):
                terminal_state = "error"
            yield event

    turn = SerialIterator(_observe(events))
    stream_state = StreamState()

    def _log_finished(
        final_state: str, **cancel_fields: Any
    ) -> None:
        # Exactly once per request, whichever path ends the turn.
        if not logged.acquire(blocking=False):
            return
        if turn_id is not None:
            state.turns.release(turn_id)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        # A finished stream reports exactly what it always did (the
        # `done` totals); a cancelled one reports what it got through.
        tool_calls, dollars = tool_calls_total, dollars_total
        if final_state == "cancelled" and terminal_state != "done":
            tool_calls, dollars = tool_results_seen, dollars_so_far
        _log.info(
            "turn_finished",
            conversation_id=body.conversation_id,
            tool_calls=tool_calls,
            dollars=round(dollars, 6),
            elapsed_ms=elapsed_ms,
            terminal_state=final_state,
            user_id=user_id,
            **cancel_fields,
        )
        capture(
            state.posthog,
            # Anonymous turns keep today's per-conversation id.
            distinct_id=user_id or body.conversation_id,
            event="chat_turn_finished",
            properties={
                "conversation_id": body.conversation_id,
                "tool_calls": tool_calls,
                "dollars": round(dollars, 6),
                "elapsed_ms": elapsed_ms,
                "terminal_state": final_state,
                "question_length": len(body.question),
                "history_length": len(body.history),
                "signed_in": user_id is not None,
            },
        )

    def _drain_and_log() -> None:
        # Off the event loop: waits for any step still in flight (its
        # OpenAI call has just been aborted), then lets the turn unwind
        # so its last cost reading is counted and its spans close.
        cancelled_at_ms = int((time.monotonic() - started) * 1000)
        unwound = drain_cancelled(turn)
        _log_finished(
            "cancelled",
            cancel_reason=cancel.reason,
            # When the client left, and how the turn then ended
            # (`cancelled`: stopped at its next model/tool call).
            cancelled_at_ms=cancelled_at_ms,
            unwound=unwound,
        )

    def _on_close() -> None:
        if stream_state.completed:
            return
        # A no-op when `/chat/cancel` already tripped the token.
        cancel.cancel("client_disconnected")
        if draining.acquire(blocking=False):
            threading.Thread(
                target=_drain_and_log, name="turn-cancel-drain", daemon=True
            ).start()

    async def stream() -> Any:
        async for chunk in sse_stream(turn, request=request, state=stream_state):
            yield chunk
        if stream_state.completed:
            _log_finished(terminal_state)

    return TurnStreamingResponse(
        stream(),
        on_close=_on_close,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            # Disable proxy buffering (Cloud Run's edge, nginx-style
            # intermediaries) so SSE frames flush to the client
            # immediately rather than pooling until the first N bytes.
            "X-Accel-Buffering": "no",
        },
    )


class CancelBody(BaseModel):
    """`POST /chat/cancel` body: the `X-MQ-Turn` id of a `/chat` request."""

    turn_id: str = Field(..., min_length=1, max_length=64)


@router.post("/chat/cancel", dependencies=[BearerAuth])
async def cancel_chat(
    body: CancelBody,
    state: AppState = Depends(get_app_state),
) -> dict[str, bool]:
    """Cancel a running turn by its relay turn id.

    Safe to repeat: a second call, or a call for a turn that already
    finished, changes nothing. `cancelled: false` also covers a turn on
    another Cloud Run instance (the registry is per instance)."""
    turn_id = parse_turn_header(body.turn_id)
    found = turn_id is not None and state.turns.cancel(turn_id, "client_cancelled")
    _log.info("turn_cancel_request", turn_id=turn_id, found=found)
    return {"cancelled": found}
