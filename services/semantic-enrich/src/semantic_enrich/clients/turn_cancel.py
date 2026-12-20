"""Turn cancellation: stop a turn's OpenAI spend when its caller goes away.

The HTTP route trips a `CancelToken` when the SSE client disconnects.
Three things then happen, all driven from here:

- **No further calls.** `CancellableOpenAIClient` wraps the turn's
  OpenAI client and raises `TurnCancelled` before any new call once the
  token is tripped. The turn pipeline also checks the token before a
  tool batch.
- **In-flight calls are aborted.** The real client's HTTP transport
  (`abortable_http_client`) registers the socket it is blocked on with
  the token bound to the calling thread; tripping the token shuts that
  socket down, so the blocked read fails at once and OpenAI sees the
  connection close. Without this, a reasoning call already sent would
  run (and bill) to the end.
- **The turn unwinds.** `TurnCancelled` is a `BaseException`, like
  `asyncio.CancelledError`, so the many `except Exception` fail-open
  and rescue handlers in the turn (guard fail-open, research rescue
  call, answer repair, tool crash handling) let it through instead of
  starting more work.

The token is bound per thread only for the duration of one client call
(`bound`), because a turn hops threads: the ASGI executor, the research
worker beside the guard, the guard pool and the tool pool.
"""
from __future__ import annotations

import socket
import threading
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from typing import Any, TypeVar

import httpcore
import httpx
import openai

from semantic_enrich.providers.logging import get_logger

_LOG = get_logger("semantic_enrich.turn_cancel")

T = TypeVar("T")


class TurnCancelled(BaseException):
    """The turn's caller went away; stop without further spend.

    A `BaseException` on purpose: the turn's broad `except Exception`
    handlers turn ordinary failures into more work (a rescue call, a
    fail-open answer), which is exactly what a cancelled turn must not do.
    """

    def __init__(self, reason: str = "cancelled") -> None:
        super().__init__(reason)
        self.reason = reason


class CancelToken:
    """Thread-safe, one-shot cancellation flag with abort callbacks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._event = threading.Event()
        self._reason: str | None = None
        self._callbacks: dict[int, Callable[[], None]] = {}
        self._next_key = 0

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    @property
    def reason(self) -> str | None:
        return self._reason

    def cancel(self, reason: str) -> bool:
        """Trip the token and run the abort callbacks. Returns True for
        the first call only, so callers can act exactly once."""
        with self._lock:
            if self._reason is not None:
                return False
            self._reason = reason
            self._event.set()
            callbacks = list(self._callbacks.values())
            self._callbacks.clear()
        for callback in callbacks:
            try:
                callback()
            except Exception as exc:  # one bad callback must not stop the others
                _LOG.warning("cancel_callback_failed", error=str(exc)[:200])
        return True

    def raise_if_cancelled(self) -> None:
        if self._reason is not None:
            raise TurnCancelled(self._reason)

    def wait(self, timeout: float | None = None) -> bool:
        """Block until cancelled or `timeout`; True when cancelled."""
        return self._event.wait(timeout)

    def on_cancel(self, callback: Callable[[], None]) -> Callable[[], None]:
        """Run `callback` when the token trips (at once if it already
        has). Returns an unregister function."""
        with self._lock:
            if self._reason is None:
                key = self._next_key
                self._next_key += 1
                self._callbacks[key] = callback
                return lambda: self._unregister(key)
        callback()
        return lambda: None

    def _unregister(self, key: int) -> None:
        with self._lock:
            self._callbacks.pop(key, None)


_BOUND = threading.local()


@contextmanager
def bound(token: CancelToken) -> Iterator[None]:
    """Make `token` the current thread's token for one client call."""
    previous = getattr(_BOUND, "token", None)
    _BOUND.token = token
    try:
        yield
    finally:
        _BOUND.token = previous


def current() -> CancelToken | None:
    """The token bound to this thread by `bound`, if any."""
    token: CancelToken | None = getattr(_BOUND, "token", None)
    return token


class CancellableOpenAIClient:
    """Per-turn view of an `OpenAIClient` that honours a `CancelToken`.

    Refuses new calls after cancellation and binds the token to the
    calling thread for the call's duration, so the abortable transport
    can shut the in-flight socket. A failure that happens because the
    token tripped mid-call surfaces as `TurnCancelled`, never as an
    ordinary error the turn would try to recover from.
    """

    def __init__(self, inner: Any, token: CancelToken) -> None:
        self._inner = inner
        self._token = token

    @property
    def cancel_token(self) -> CancelToken:
        return self._token

    def _call(self, method: str, fn: Callable[[], T]) -> T:
        if self._token.cancelled:
            _LOG.info("openai_call_refused", method=method, reason=self._token.reason)
            raise TurnCancelled(self._token.reason or "cancelled")
        started = time.monotonic()
        with bound(self._token):
            try:
                return fn()
            except TurnCancelled:
                raise
            except Exception as exc:
                if self._token.cancelled:
                    _LOG.info(
                        "openai_call_aborted",
                        method=method,
                        call_ms=int((time.monotonic() - started) * 1000),
                        reason=self._token.reason,
                        error=type(exc).__name__,
                    )
                    raise TurnCancelled(self._token.reason or "cancelled") from exc
                raise

    def embed(self, texts: list[str]) -> list[list[float]]:
        result: list[list[float]] = self._call("embed", lambda: self._inner.embed(texts))
        return result

    def generate_structured(self, *args: Any, **kwargs: Any) -> Any:
        return self._call("generate_structured", lambda: self._inner.generate_structured(*args, **kwargs))

    def chat_with_tools(self, *args: Any, **kwargs: Any) -> Any:
        return self._call("chat_with_tools", lambda: self._inner.chat_with_tools(*args, **kwargs))

    def respond(self, *args: Any, **kwargs: Any) -> Any:
        return self._call("respond", lambda: self._inner.respond(*args, **kwargs))

    def __getattr__(self, name: str) -> Any:
        # Anything else (test-fake bookkeeping, SDK passthroughs) is the
        # wrapped client's.
        return getattr(self._inner, name)


# ── abortable HTTP transport ────────────────────────────────────────


class _AbortableStream(httpcore.NetworkStream):
    """A network stream whose blocking reads and writes can be cut short
    by the calling thread's `CancelToken`."""

    def __init__(self, inner: httpcore.NetworkStream) -> None:
        self._inner = inner
        self._aborted = False

    def _guard(self, op: Callable[[], T], error: type[Exception]) -> T:
        token = current()
        if token is None:
            return op()
        unregister = token.on_cancel(self._abort)
        try:
            if self._aborted:
                raise error("turn cancelled")
            return op()
        finally:
            unregister()

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._guard(lambda: self._inner.read(max_bytes, timeout), httpcore.ReadError)

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._guard(lambda: self._inner.write(buffer, timeout), httpcore.WriteError)

    def close(self) -> None:
        self._inner.close()

    def start_tls(
        self,
        ssl_context: Any,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore.NetworkStream:
        return _AbortableStream(self._inner.start_tls(ssl_context, server_hostname, timeout))

    def get_extra_info(self, info: str) -> Any:
        if info == "is_readable" and self._aborted:
            # An aborted connection must never go back into service:
            # the pool treats a readable idle socket as dropped.
            return True
        return self._inner.get_extra_info(info)

    def _abort(self) -> None:
        """Shut the socket down (not just close it: a close from another
        thread does not wake a blocked read on Linux; a shutdown does,
        and sends the FIN that tells OpenAI the client is gone)."""
        self._aborted = True
        sock = self._inner.get_extra_info("socket")
        if not isinstance(sock, socket.socket):
            _LOG.warning("openai_abort_no_socket")
            return
        try:
            # The base-class shutdown, not SSLSocket's override, so the
            # TLS object the reading thread is inside stays intact.
            socket.socket.shutdown(sock, socket.SHUT_RDWR)
        except OSError as exc:
            # Already closed by the peer or the pool: the read is over.
            _LOG.info("openai_abort_socket_already_closed", error=str(exc)[:120])


class _AbortableBackend(httpcore.NetworkBackend):
    def __init__(self, inner: httpcore.NetworkBackend) -> None:
        self._inner = inner

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.NetworkStream:
        return _AbortableStream(
            self._inner.connect_tcp(
                host,
                port,
                timeout=timeout,
                local_address=local_address,
                socket_options=socket_options,
            )
        )

    def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.NetworkStream:
        return _AbortableStream(
            self._inner.connect_unix_socket(path, timeout=timeout, socket_options=socket_options)
        )

    def sleep(self, seconds: float) -> None:
        self._inner.sleep(seconds)


def abortable_http_client() -> httpx.Client:
    """The httpx client for `openai.OpenAI`: the SDK's defaults, with a
    connection pool whose sockets a tripped `CancelToken` can shut.

    httpx has no public hook for the network backend, so this reaches
    into `HTTPTransport._pool`. `tests/unit/test_turn_cancel.py` fails
    if an httpx upgrade moves it; until then a missing hook only logs
    `openai_abort_unavailable` and the turn still stops before its next
    call.
    """
    transport = httpx.HTTPTransport(limits=openai.DEFAULT_CONNECTION_LIMITS)
    pool = getattr(transport, "_pool", None)
    backend = getattr(pool, "_network_backend", None)
    if isinstance(backend, httpcore.NetworkBackend):
        pool._network_backend = _AbortableBackend(backend)  # type: ignore[union-attr]
    else:
        _LOG.warning("openai_abort_unavailable", transport=type(transport).__name__)
    return openai.DefaultHttpxClient(transport=transport)


def transport_is_abortable(client: httpx.Client) -> bool:
    """True when `client`'s pool runs on the abortable backend."""
    transport = getattr(client, "_transport", None)
    pool = getattr(transport, "_pool", None)
    return isinstance(getattr(pool, "_network_backend", None), _AbortableBackend)


__all__ = [
    "CancelToken",
    "CancellableOpenAIClient",
    "TurnCancelled",
    "abortable_http_client",
    "bound",
    "current",
    "transport_is_abortable",
]
