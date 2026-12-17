"""`POST /chat` — SSE-framed agent turn.

Delegates the whole turn to the flag-selected loop via
`AppState.run_turn`; the route only marshals the request body, wraps
the sync event iterator into an async byte stream, and slaps the
SSE-required response headers on the way out.
"""
from __future__ import annotations

import time
from typing import Any

import structlog
from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from semantic_enrich.core.agent_events import Done, ErrorEvent
from semantic_enrich.core.agent_request import ChatRequest
from starlette.concurrency import run_in_threadpool

from agent_service.auth import BearerAuth
from agent_service.deps import AppState, get_app_state
from agent_service.sse import sse_stream
from agent_service.telemetry import USER_HEADER, capture, parse_user_header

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
) -> StreamingResponse:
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
    events = state.run_turn(chat_request, session_parent=session_parent)
    # Signed-in app user, for analytics and logs only. Deliberately not
    # passed into `ChatRequest`: the turn pipeline behaves the same with
    # or without it, and it never reaches a prompt or a trace.
    user_id = parse_user_header(request.headers.get(USER_HEADER))

    started = time.monotonic()
    tool_calls_total = 0
    dollars_total = 0.0
    terminal_state = "unknown"

    def _observe(chunk_iter: Any) -> Any:
        """Wrap the loop iterator so the route can log a single
        `turn_finished` event after the SSE stream drains — regardless of
        whether the client stayed connected."""
        nonlocal tool_calls_total, dollars_total, terminal_state
        for event in chunk_iter:
            if isinstance(event, Done):
                tool_calls_total = event.total_tool_calls
                dollars_total = event.total_dollars
                terminal_state = "done"
            elif isinstance(event, ErrorEvent):
                terminal_state = "error"
            yield event

    async def stream() -> Any:
        try:
            async for chunk in sse_stream(_observe(events), request=request):
                yield chunk
        finally:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            _log.info(
                "turn_finished",
                conversation_id=body.conversation_id,
                tool_calls=tool_calls_total,
                dollars=round(dollars_total, 6),
                elapsed_ms=elapsed_ms,
                terminal_state=terminal_state,
                user_id=user_id,
            )
            capture(
                state.posthog,
                # Anonymous turns keep today's per-conversation id.
                distinct_id=user_id or body.conversation_id,
                event="chat_turn_finished",
                properties={
                    "conversation_id": body.conversation_id,
                    "tool_calls": tool_calls_total,
                    "dollars": round(dollars_total, 6),
                    "elapsed_ms": elapsed_ms,
                    "terminal_state": terminal_state,
                    "question_length": len(body.question),
                    "history_length": len(body.history),
                    "signed_in": user_id is not None,
                },
            )

    return StreamingResponse(
        stream(),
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
