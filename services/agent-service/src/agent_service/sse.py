"""SSE encoding helpers and the turn's disconnect plumbing.

The 5.1 loop yields typed events; each has its own `to_sse_frame()`.
The service adds a keep-alive comment every so often so intermediaries
(Cloud Run's edge, browser fetch buffers) don't drop the connection on
a quiet turn.

A client that goes away must stop the turn, not just the byte stream:
the turn is a sync iterator stepped on worker threads, and ASGI
cancellation never reaches it. So:

- `SerialIterator` makes stepping the turn thread-safe, so a cancelled
  turn can be stepped to its end from another thread while a step that
  was already in flight finishes first.
- `sse_stream` records whether the turn ran to its end (`StreamState`).
- `TurnStreamingResponse` calls back when the response is over on
  every path (normal end, ASGI disconnect cancellation, send failure),
  so the route can trip the turn's cancel token exactly when the
  stream did not complete.
- `drain_cancelled` steps a cancelled turn until it unwinds, so its
  `finally` blocks run (span closed, research worker stopped) and its
  last cost reading is seen.
"""
from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator, Callable, Iterator
from dataclasses import dataclass
from typing import Any

import structlog
from semantic_enrich.clients.turn_cancel import TurnCancelled
from semantic_enrich.core.agent_events import AgentEvent
from starlette.requests import Request
from starlette.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

_log = structlog.get_logger("agent_service.sse")

# One `:` comment every 15s. SSE spec ignores comment lines but the
# transport keeps the connection alive.
_KEEPALIVE_INTERVAL_S = 15.0

# A cancelled turn stops at its next model or tool call, so draining it
# takes a handful of steps. The cap only guards against a loop bug.
_DRAIN_MAX_EVENTS = 10_000


class SerialIterator:
    """Thread-safe wrapper: one `next()` at a time, from any thread."""

    def __init__(self, inner: Iterator[AgentEvent]) -> None:
        self._inner = inner
        self._lock = threading.Lock()
        self._error: BaseException | None = None

    def __iter__(self) -> SerialIterator:
        return self

    def __next__(self) -> AgentEvent:
        with self._lock:
            # A generator that raised is finished, and a later `next()`
            # would just say StopIteration. Keep the exception, so the
            # drain still learns the turn was cancelled when the step
            # that raised it ran on a thread nobody was waiting on any more.
            if self._error is not None:
                raise self._error
            try:
                return next(self._inner)
            except StopIteration:
                raise
            except BaseException as exc:
                self._error = exc
                raise

    def close(self) -> None:
        close = getattr(self._inner, "close", None)
        if close is None:
            return
        with self._lock:
            close()


@dataclass
class StreamState:
    """Set by `sse_stream`. `completed`: the turn iterator was exhausted
    (or failed and the error frame was sent). `cancelled`: the turn was
    cancelled while the client was still reading (`POST /chat/cancel`)."""

    completed: bool = False
    cancelled: bool = False


async def sse_stream(
    events: Iterator[AgentEvent],
    *,
    request: Request | None = None,
    state: StreamState | None = None,
) -> AsyncIterator[bytes]:
    """Adapt the sync event iterator into an async byte stream.

    Runs the sync loop on a worker thread so the ASGI event loop stays
    unblocked. Consumes one event per await, allowing the client's
    disconnect to short-circuit the stream between events. `state`
    tells the caller whether the turn ran to its end.
    """
    loop = asyncio.get_event_loop()
    iterator: Iterator[AgentEvent] = events
    sentinel: Any = object()
    last_yield = loop.time()
    while True:
        # Best-effort client-disconnect check between events. Cloud Run
        # signals a closed socket via the ASGI receive channel; Starlette
        # exposes it through `Request.is_disconnected()`.
        if request is not None and await request.is_disconnected():
            return

        # Pull the next event on a worker thread so we don't block the
        # ASGI loop while the sync loop calls into OpenAI / BQ.
        try:
            event = await loop.run_in_executor(
                None, lambda: next(iterator, sentinel)
            )
        except TurnCancelled as cancelled:
            # Cancelled from outside while this stream was still open:
            # end it with one terminal frame. The route logs the turn.
            if state is not None:
                state.cancelled = True
            yield _error_frame(
                "turn cancelled", reason="turn_cancelled", detail=cancelled.reason
            )
            return
        except Exception as exc:  # pragma: no cover - defensive
            # A raw exception escaping the loop iterator is exceptional;
            # surface it to the client as a synthetic error frame rather
            # than blowing up the ASGI middleware chain.
            if state is not None:
                state.completed = True
            yield _error_frame(str(exc))
            return

        if event is sentinel:
            if state is not None:
                state.completed = True
            return

        yield event.to_sse_frame().encode("utf-8")
        now = loop.time()
        if now - last_yield > _KEEPALIVE_INTERVAL_S:
            yield b": keepalive\n\n"
            last_yield = now
        else:
            last_yield = now


class TurnStreamingResponse(StreamingResponse):
    """`StreamingResponse` that reports when it is over, on every path.

    Starlette cancels the body task on `http.disconnect` but leaves the
    body generator suspended, so a `finally` inside it may run late or
    never. `on_close` runs here instead, synchronously, as soon as the
    response is done."""

    def __init__(
        self,
        content: AsyncIterator[bytes],
        *,
        on_close: Callable[[], None],
        **kwargs: Any,
    ) -> None:
        super().__init__(content, **kwargs)
        self._on_close = on_close

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._on_close()


def drain_cancelled(turn: SerialIterator) -> str:
    """Step a cancelled turn until it unwinds; return how it ended.

    `cancelled`: it hit `TurnCancelled` (the usual case). `completed`:
    it needed no further model or tool call and finished on its own.
    `error`: it raised something else (logged). Waits for a step
    already in flight on another thread before taking its own."""
    try:
        for count, _event in enumerate(turn, start=1):
            if count >= _DRAIN_MAX_EVENTS:
                _log.error("turn_drain_runaway", events=count)
                turn.close()
                return "error"
    except TurnCancelled:
        return "cancelled"
    except Exception as exc:
        _log.warning("turn_drain_failed", error=str(exc)[:300])
        return "error"
    return "completed"


def _error_frame(
    message: str,
    *,
    reason: str = "stream_internal_error",
    detail: str | None = None,
) -> bytes:
    """Fallback SSE frame for a turn that ended outside the loop's own
    terminal events (a raw exception, or a cancellation).

    Mirrors `ErrorEvent` shape so a client parser can consume it the
    same way as a loop-emitted terminal error.
    """
    import json

    payload: dict[str, Any] = {
        "type": "error",
        "message": message,
        "retryable": True,
        "reason": reason,
    }
    if detail is not None:
        payload["detail"] = detail
    return (
        "event: error\n"
        f"data: {json.dumps(payload)}\n\n"
    ).encode()
