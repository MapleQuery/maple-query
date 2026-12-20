"""Turn/session span plumbing + prompt-size gauge for the agent loop.

Three pieces:

- `run_turn_traced` — generator driver that owns the `agent.run_turn`
  Braintrust span around `run_turn`. Loop-agnostic: it observes the
  event stream, never the loop internals, so a future pipeline that
  emits the same events gets the same tracing for free.
- `SessionSpanMap` — conversation_id → exported session-span parent
  string. A conversation spans multiple HTTP requests, so the session
  root can't be one long-lived open span (instances recycle); instead
  the root is opened, exported, and closed on first sight of a
  conversation_id, and every turn attaches to the export string.
- `count_prompt_tokens` — tiktoken gauge for the rendered system
  prompt, measured once at startup and stamped on every turn span.

All of it is a no-op passthrough when tracing is unconfigured
(`agent_trace_sessions=False` or no Braintrust key): `run_turn_traced`
delegates straight to `run_turn` and the event stream is byte-identical
to the untraced loop.
"""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field, replace
from typing import Any

from semantic_enrich.clients.turn_cancel import (
    CancellableOpenAIClient,
    CancelToken,
    TurnCancelled,
)
from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_events
from semantic_enrich.core.agent.phases import PipelineDeps
from semantic_enrich.core.agent_loop import ChatRequest, LoopDeps, run_turn
from semantic_enrich.providers import braintrust_tracing
from semantic_enrich.providers.logging import get_logger

# Both orchestrators share the deps fields this wrapper touches
# (settings, prompt_hash, snapshot_hash_provider, system_prompt_tokens,
# trace_parent), so one driver traces either loop.
TracedDeps = LoopDeps | PipelineDeps
RunTurnFn = Callable[..., Iterator[agent_events.AgentEvent]]


def tracing_active(settings: Settings) -> bool:
    """True when the turn/session/tool span wrappers should run."""
    return settings.agent_trace_sessions and braintrust_tracing.is_enabled()


def count_prompt_tokens(text: str, *, model: str) -> int | None:
    """Token count of `text` under `model`'s tokenizer, or None when the
    tokenizer is unavailable (unknown model falls back to o200k_base;
    None only happens when tiktoken can't load an encoding at all, e.g.
    first run on an offline machine with a cold cache)."""
    import tiktoken

    try:
        try:
            encoding = tiktoken.encoding_for_model(model)
        except KeyError:
            encoding = tiktoken.get_encoding("o200k_base")
        return len(encoding.encode(text))
    except Exception:
        return None


class TurnObserver:
    """Accumulate turn-level output/metadata from the event stream.

    `tokens_in_per_call` / `tokens_out_per_call` are per-model-call
    deltas recovered from the cumulative `CostUpdate` totals — the
    series that shows prompt growth across loop iterations."""

    def __init__(self) -> None:
        self.turn_id = ""
        self.cached = False
        self.final_message = ""
        self.tool_call_count = 0
        self.dollars_spent = 0.0
        # "abandoned" survives only when the caller drops the iterator
        # before a terminal event arrives (client disconnect).
        self.terminal = "abandoned"
        self.tokens_in_per_call: list[int] = []
        self.tokens_out_per_call: list[int] = []
        self._prev_tokens_in = 0
        self._prev_tokens_out = 0
        # Set when the turn emitted a triage_result (v2 loop only).
        self.triage: dict[str, object] | None = None
        # Set when the turn emitted verification events (v2 loop only).
        self.verify: dict[str, object] | None = None
        # Descriptive-rubric verdicts, kept apart from the fit metric:
        # the two checkers judge different things and averaging them
        # would make the act-flip precision gate meaningless.
        self.verify_explore: dict[str, object] | None = None
        # Deterministic numeric-bounds findings. Kept as a list because
        # a turn can produce several, and every one is evidence for the
        # act-flip precision gate — it has no other durable record.
        self.magnitude: list[dict[str, object]] = []
        # top_similarity of every datasets_ranked event, in call order.
        # Feeds the similarity-floor calibration report.
        self.top_similarities: list[float | None] = []
        # Number of reformulation events (v2 loop only).
        self.reformulations = 0
        # The turn record as emitted (v2 loop only). Carries the
        # outcome tag, the packages listed, and every search tried —
        # the inputs the guided-recovery baseline is computed from.
        self.turn_record: dict[str, Any] | None = None
        # Offers emitted this turn (v2 loop only).
        self.suggestions: list[dict[str, Any]] = []

    def observe(self, event: agent_events.AgentEvent) -> None:
        if isinstance(event, agent_events.TurnStart):
            self.turn_id = event.turn_id
            self.cached = event.cached
        elif isinstance(event, agent_events.DatasetsRanked):
            self.top_similarities.append(event.top_similarity)
        elif isinstance(event, agent_events.Reformulation):
            self.reformulations += 1
        elif isinstance(event, agent_events.MessageDelta):
            self.final_message += event.delta
        elif isinstance(event, agent_events.CostUpdate):
            self.tokens_in_per_call.append(
                event.tokens_in_total - self._prev_tokens_in
            )
            self.tokens_out_per_call.append(
                event.tokens_out_total - self._prev_tokens_out
            )
            self._prev_tokens_in = event.tokens_in_total
            self._prev_tokens_out = event.tokens_out_total
        elif isinstance(event, agent_events.Suggestions):
            self.suggestions = list(event.items)
        elif isinstance(event, agent_events.TurnRecordEvent):
            self.turn_record = event.record
        elif isinstance(event, agent_events.TriageResult):
            self.triage = {
                "category": event.category,
                "confidence": event.confidence,
                "enforced": event.enforced,
            }
        elif isinstance(event, agent_events.Verification) and (
            event.kind == "explore"
        ):
            self.verify_explore = {
                "fits": event.fits,
                "action": event.action,
                "confidence": event.confidence,
                "reason": event.reason,
                "enforced": event.enforced,
            }
        elif isinstance(event, agent_events.Verification) and (
            event.kind == "magnitude"
        ):
            # Deliberately NOT folded into `self.verify`: the fits-rate
            # metric is about the LLM fit checker, and seeding it with a
            # deterministic bounds verdict would make it meaningless.
            self.magnitude.append(
                {
                    "action": event.action,
                    "reason": event.reason,
                    "enforced": event.enforced,
                }
            )
        elif isinstance(event, agent_events.Verification):
            # Only fit-check verdicts feed the fits-rate metric; the
            # deterministic magnitude gate emits its own verification
            # events (kind="magnitude") which must not seed fits_first.
            # First check seeds the entry; a second event means a
            # verify retry happened and carries the final verdict.
            if self.verify is None:
                self.verify = {
                    "fits_first": event.fits,
                    "action_first": event.action,
                    "fits_final": event.fits,
                    "retried": False,
                }
            else:
                self.verify["fits_final"] = event.fits
                self.verify["retried"] = True
        elif isinstance(event, agent_events.Done):
            self.tool_call_count = event.total_tool_calls
            self.dollars_spent = event.total_dollars
            self.terminal = "done"
        elif isinstance(event, agent_events.ErrorEvent):
            self.terminal = (
                "timeout" if event.reason == "turn_timeout" else "error"
            )

    def output(self) -> dict[str, object]:
        return {
            "final_message": self.final_message,
            "tool_call_count": self.tool_call_count,
            "dollars_spent": self.dollars_spent,
            "terminal": self.terminal,
        }

    def metadata(self) -> dict[str, object]:
        meta: dict[str, object] = {
            "turn_id": self.turn_id,
            "cached": self.cached,
            "tokens_in_per_call": self.tokens_in_per_call,
            "tokens_out_per_call": self.tokens_out_per_call,
        }
        if self.triage is not None:
            meta["triage"] = self.triage
        if self.verify is not None:
            meta["verify"] = self.verify
        # Both of these were collected and then dropped before the span,
        # which left two shadow-mode gates with no durable record: the
        # only trace was Cloud Logging, on a 30-day roll-off that expires
        # faster than the evidence accumulates.
        if self.verify_explore is not None:
            meta["verify_explore"] = self.verify_explore
        if self.magnitude:
            meta["magnitude"] = self.magnitude
        return meta


def run_turn_traced(
    *,
    request: ChatRequest,
    deps: TracedDeps,
    session_parent: str | None = None,
    run_turn_fn: RunTurnFn | None = None,
    loop_impl: str = "v1",
    cancel: CancelToken | None = None,
) -> Iterator[agent_events.AgentEvent]:
    """Drive one turn with an `agent.run_turn` span around it.

    The `with` block lives inside this generator, so the span closes on
    every exit path: normal exhaustion, an exception, or the caller
    abandoning the iterator (GeneratorExit / GC both unwind through the
    context manager). Each resumption re-enters the current-span scope
    so `wrap_openai` auto-spans attach even when the caller iterates
    from a threadpool.

    `run_turn_fn` selects the orchestrator (default: the v1 loop);
    `loop_impl` is stamped on the turn span so runs are attributable.

    With tracing off this is a plain passthrough to the loop.

    `cancel` (the HTTP route's disconnect token) binds a cancel-aware
    OpenAI client into this turn's deps: once tripped, no new model
    call starts, the one in flight is aborted, and `TurnCancelled`
    unwinds the turn (the span records `terminal: cancelled`)."""
    driver: RunTurnFn = run_turn_fn if run_turn_fn is not None else run_turn
    if cancel is not None:
        deps = bind_cancel(deps, cancel)
    if not tracing_active(deps.settings):
        yield from driver(request=request, deps=deps)
        return

    # One snapshot-hash lookup serves both the span metadata and the
    # loop's own cache-key computation.
    snapshot_provider = _memoized(deps.snapshot_hash_provider)
    snapshot_hash = snapshot_provider()

    with braintrust_tracing.trace_span(
        name="agent.run_turn",
        parent=session_parent,
        input_={
            "question": request.question,
            "conversation_id": request.conversation_id,
        },
        metadata={
            "prompt_hash": deps.prompt_hash,
            "snapshot_hash": snapshot_hash,
            "loop_impl": loop_impl,
            "system_prompt_tokens": deps.system_prompt_tokens,
        },
    ) as span:
        turn_deps = replace(
            deps,
            snapshot_hash_provider=snapshot_provider,
            trace_parent=span.export() or None,
        )
        observer = TurnObserver()
        inner = driver(request=request, deps=turn_deps)
        try:
            while True:
                with braintrust_tracing.span_current_scope(span):
                    try:
                        event = next(inner)
                    except StopIteration:
                        break
                observer.observe(event)
                yield event
        except TurnCancelled:
            observer.terminal = "cancelled"
            raise
        finally:
            span.log(output=observer.output(), metadata=observer.metadata())


def bind_cancel(deps: TracedDeps, cancel: CancelToken) -> TracedDeps:
    """This turn's deps with a cancel-aware OpenAI client (and, for the
    v2 pipeline, the token itself for its pre-tool check)."""
    client = CancellableOpenAIClient(deps.openai_client, cancel)
    if isinstance(deps, PipelineDeps):
        return replace(deps, openai_client=client, cancel=cancel)
    return replace(deps, openai_client=client)


@dataclass
class SessionSpanMap:
    """Thread-safe LRU+TTL map of conversation_id → session-span export.

    In-process and best-effort: an instance restart mid-conversation
    yields a second session root for the same conversation_id, which is
    accepted at current scale. The lock covers span creation too, so
    concurrent first requests for one conversation create exactly one
    session span."""

    max_entries: int
    ttl_seconds: int
    enabled: bool = True
    _entries: OrderedDict[str, tuple[str, float]] = field(
        default_factory=OrderedDict
    )
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def get_or_create(self, conversation_id: str) -> str | None:
        """Return the exported session parent for `conversation_id`,
        creating (and immediately closing) the session root on first
        sight. None when tracing is disabled."""
        if not self.enabled or not braintrust_tracing.is_enabled():
            return None
        now = time.monotonic()
        with self._lock:
            hit = self._entries.get(conversation_id)
            if hit is not None:
                export, created_at = hit
                if now - created_at <= self.ttl_seconds:
                    self._entries.move_to_end(conversation_id)
                    return export
                self._entries.pop(conversation_id, None)
            export = braintrust_tracing.export_new_span(
                name="session",
                input_={"conversation_id": conversation_id},
                metadata={"conversation_id": conversation_id},
            )
            if not export:
                return None
            self._entries[conversation_id] = (export, now)
            while len(self._entries) > self.max_entries:
                self._entries.popitem(last=False)
            return export


def session_span_map_from_settings(settings: Settings) -> SessionSpanMap:
    return SessionSpanMap(
        max_entries=settings.agent_trace_session_map_entries,
        ttl_seconds=settings.agent_trace_session_ttl_seconds,
        enabled=settings.agent_trace_sessions,
    )


def log_prompt_gauge(
    *, prompt: str, prompt_hash: str, settings: Settings
) -> int:
    """Measure the rendered system prompt and log the startup gauge.

    Returns the token count (0 when the tokenizer is unavailable) so
    callers can stash it on `LoopDeps.system_prompt_tokens`."""
    log = get_logger("semantic_enrich.agent_tracing")
    tokens = count_prompt_tokens(
        prompt, model=settings.openai_generation_model
    )
    if tokens is None:
        log.warning(
            "system_prompt_gauge_unavailable", prompt_hash=prompt_hash
        )
        return 0
    log.info(
        "system_prompt_gauge",
        system_prompt_tokens=tokens,
        prompt_hash=prompt_hash,
    )
    return tokens


def _memoized(fn: Callable[[], str]) -> Callable[[], str]:
    value: list[str] = []

    def wrapper() -> str:
        if not value:
            value.append(fn())
        return value[0]

    return wrapper
