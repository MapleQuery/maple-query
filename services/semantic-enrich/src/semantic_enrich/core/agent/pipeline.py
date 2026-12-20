"""The turn orchestrator: guard → memory → research → answer check.

- **guard** (`system_guard`): the only refusal. Questions about the
  system itself get a fixed line; everything else continues.
- **memory**: replay cache + compacted history.
- **research** (`research`): one Responses-API tool loop with every
  tool visible; forces a government web search if the draft cites no
  government source.
- **answer check** (`answer_check`): link strip, numbers-in-tool-outputs
  check with one repair call, scoped absolutes, code-rendered coverage
  line.

There is no answer-fit verifier, no "Partial answer" banner, no
"What I searched" footer and no suggestion chips: each of those could
only reword or veto an answer, never find more data.

External contract is unchanged: SSE event stream, exactly one terminal
`done`/`error` per turn.
"""

from __future__ import annotations

import queue
import threading
import uuid
from collections.abc import Callable, Generator, Iterator
from dataclasses import dataclass, field
from typing import Any

from semantic_enrich.clients.turn_cancel import TurnCancelled
from semantic_enrich.core import agent_events, agent_history
from semantic_enrich.core.agent import answer_check, records, research, system_guard
from semantic_enrich.core.agent.phases import (
    PipelineDeps,
    ResearchResult,
    SystemHint,
    TriageOutcome,
    TurnContext,
)
from semantic_enrich.core.agent_request import ChatRequest
from semantic_enrich.providers.logging import get_logger

_LOG = get_logger("semantic_enrich.agent.pipeline")

# Shown only when research produced no text at all (should not happen;
# kept so a turn always ends with a message).
_EMPTY_ANSWER = (
    "I couldn't put together an answer from official sources this time. "
    "Try rephrasing with the jurisdiction or period you mean."
)


@dataclass
class PipelineOutcome:
    """Collected form of a turn for the harness and tests."""

    turn_id: str
    final_message: str
    tool_call_count: int
    dollars_spent: float
    events: list[agent_events.AgentEvent] = field(default_factory=list)
    cache_hit: bool = False


def run_turn(
    *,
    request: ChatRequest,
    deps: PipelineDeps,
) -> Iterator[agent_events.AgentEvent]:
    try:
        agent_history.validate(request.history, settings=deps.settings)
    except agent_history.InvalidHistoryError as exc:
        yield agent_events.TurnStart(
            conversation_id=request.conversation_id,
            turn_id=uuid.uuid4().hex,
            cached=False,
        )
        yield agent_events.ErrorEvent(
            message=str(exc),
            retryable=False,
            reason="invalid_history",
        )
        return

    ctx = TurnContext.begin(request=request, deps=deps)
    try:
        yield from _drive(ctx)
    except TurnCancelled:
        # The caller left (see `clients.turn_cancel`). One last meter
        # reading, so the spend so far is seen: a tool's own spend (web
        # search) is otherwise only reported with the next model call,
        # which a cancelled turn never makes. Not recorded: nothing of a
        # cancelled turn reaches the replay cache.
        yield agent_events.CostUpdate(
            tokens_in_total=ctx.tokens_in_total,
            tokens_out_total=ctx.tokens_out_total,
            dollars_spent=round(ctx.dollars_spent, 6),
        )
        raise


def _drive(ctx: TurnContext) -> Iterator[agent_events.AgentEvent]:
    request = ctx.request
    deps = ctx.deps

    def record(event: agent_events.AgentEvent) -> agent_events.AgentEvent:
        ctx.events.append(event)
        return event

    # ── guard ──
    # A pattern ruling is immediate. A question that refers to the
    # assistant starts the nano classifier in the background; research
    # runs meanwhile and is cancelled if the verdict is "blocked".
    yield record(agent_events.PhaseStart(phase="guard"))
    start = getattr(deps.triage, "start", None)
    started = start(ctx) if start is not None else deps.triage.classify(ctx)
    pending: system_guard.PendingGuard | None = None
    if isinstance(started, system_guard.PendingGuard):
        pending = started
    else:
        if (yield from _apply_guard(ctx, started, record)):
            return

    # ── memory ──
    yield record(agent_events.PhaseStart(phase="memory"))
    recall = deps.memory.recall(ctx)
    for event in recall.events:
        yield record(event)
    if recall.replay is not None:
        # Never replay before the guard has ruled.
        if pending is not None and (yield from _apply_guard(ctx, pending.outcome(), record)):
            return
        yield from recall.replay
        return
    ctx.history_messages = recall.history_messages

    yield record(
        agent_events.TurnStart(
            conversation_id=request.conversation_id,
            turn_id=ctx.turn_id,
            cached=False,
        )
    )
    ctx.turn_start_emitted = True

    # ── research ──
    yield record(agent_events.PhaseStart(phase="research"))
    if pending is None:
        result = yield from _record_stream(ctx, research.run(ctx, hints=list(recall.hints)))
    else:
        guarded = yield from _research_beside_guard(
            ctx, research.run(ctx, hints=list(recall.hints)), pending, record
        )
        if guarded is None:
            return
        result = guarded
    if result.terminal_reason in ("error", "timeout") and not result.candidate_answer:
        # Final meter reading first, so a failed turn's spend is visible.
        yield record(
            agent_events.CostUpdate(
                tokens_in_total=ctx.tokens_in_total,
                tokens_out_total=ctx.tokens_out_total,
                dollars_spent=round(ctx.dollars_spent, 6),
            )
        )
        yield record(_terminal_error_event(result))
        return

    # ── answer check ──
    checked = _check(ctx, result)
    yield record(
        agent_events.AnswerCheck(
            links_stripped=checked.links_stripped[:20],
            unsupported_numbers=checked.unsupported[:20],
            repaired=checked.repaired,
            sentences_dropped=checked.sentences_dropped,
            absolutes_scoped=checked.absolutes_scoped,
            coverage_line=checked.coverage_line,
            citations=checked.citations,
        )
    )
    yield from _finish(ctx, message=checked.text or _EMPTY_ANSWER, result=result, record=record)


def _check(ctx: TurnContext, result: ResearchResult) -> answer_check.CheckResult:
    settings = ctx.deps.settings

    def repair(prompt: str) -> str | None:
        left = settings.agent_turn_timeout_seconds - ctx.elapsed_ms() / 1000.0
        if ctx.trace.last_response_id is None or left < 15:
            # No time for a repair call: the deterministic drop still runs.
            return None
        try:
            resp = ctx.deps.openai_client.respond(
                model=settings.agent_research_model,
                instructions=ctx.deps.system_prompt,
                input=[{"role": "user", "content": prompt}],
                previous_response_id=ctx.trace.last_response_id,
                reasoning_effort="low",
                max_output_tokens=settings.agent_research_max_output_tokens,
                timeout_s=max(10.0, left - 5.0),
            )
        except Exception as exc:  # the unrepaired answer still gets the deterministic pass
            _LOG.warning("answer_repair_failed", error=str(exc)[:300])
            return None
        ctx.charge_model_call(
            tokens_in=resp.tokens_in, tokens_out=resp.tokens_out, cached_in=resp.cached_tokens
        )
        return resp.text

    checked = answer_check.run(
        result.candidate_answer,
        question=ctx.request.question,
        tool_texts=ctx.trace.tool_texts,
        returned_urls=ctx.state.returned_urls,
        coverages=ctx.trace.coverages,
        repair=repair,
        numeric_check=settings.agent_numeric_check,
    )
    _LOG.info(
        "answer_check",
        links_stripped=len(checked.links_stripped),
        unsupported=checked.unsupported[:10],
        repaired=checked.repaired,
        dropped=checked.sentences_dropped,
        citations=checked.citations,
    )
    return checked


def run_turn_collected(*, request: ChatRequest, deps: PipelineDeps) -> PipelineOutcome:
    events: list[agent_events.AgentEvent] = []
    for event in run_turn(request=request, deps=deps):
        events.append(event)
    turn_id = ""
    final = ""
    tool_calls = 0
    dollars = 0.0
    cache_hit = False
    for event in events:
        if isinstance(event, agent_events.TurnStart):
            turn_id = event.turn_id
            cache_hit = event.cached
        elif isinstance(event, agent_events.MessageDelta):
            final += event.delta
        elif isinstance(event, agent_events.Done):
            tool_calls = event.total_tool_calls
            dollars = event.total_dollars
    return PipelineOutcome(
        turn_id=turn_id,
        final_message=final,
        tool_call_count=tool_calls,
        dollars_spent=dollars,
        events=events,
        cache_hit=cache_hit,
    )


def _apply_guard(
    ctx: TurnContext,
    outcome: TriageOutcome,
    record: Callable[[agent_events.AgentEvent], agent_events.AgentEvent],
) -> Generator[agent_events.AgentEvent, None, bool]:
    """Emit the guard's events; on a block, finish the turn with the
    refusal and return True."""
    ctx.triage_category = outcome.category
    for event in outcome.events:
        yield record(event)
    if outcome.short_circuit is None:
        return False
    yield from _finish(ctx, message=outcome.short_circuit, result=None, record=record)
    return True


_POLL_S = 0.05


def _research_beside_guard(
    ctx: TurnContext,
    inner: Generator[agent_events.AgentEvent, None, ResearchResult],
    pending: system_guard.PendingGuard,
    record: Callable[[agent_events.AgentEvent], agent_events.AgentEvent],
) -> Generator[agent_events.AgentEvent, None, ResearchResult | None]:
    """Run research on a worker thread while the classifier decides.

    Returns the research result, or None when the classifier blocked
    the question (the refusal has then been emitted and research is
    cancelled: the worker closes the research generator at its next
    step and its remaining events are dropped)."""
    events: queue.Queue[tuple[str, Any]] = queue.Queue()
    cancel = threading.Event()

    def pump() -> None:
        try:
            while not cancel.is_set():
                try:
                    event = next(inner)
                except StopIteration as stop:
                    events.put(("done", stop.value))
                    return
                events.put(("event", event))
            inner.close()
        except BaseException as exc:  # surfaced on the pipeline thread
            events.put(("raise", exc))

    mark = len(ctx.events)
    worker = threading.Thread(target=pump, name="research", daemon=True)
    worker.start()
    ruled = False
    try:
        while True:
            if not ruled and pending.done():
                ruled = True
                outcome = pending.outcome()
                if outcome.short_circuit is not None:
                    cancel.set()
                    # Research events stay out of the turn record and
                    # the replay cache; the client already saw them.
                    del ctx.events[mark:]
                    _LOG.info("system_guard_cancelled_research")
                yield from _apply_guard(ctx, outcome, record)
                if outcome.short_circuit is not None:
                    return None
            try:
                kind, value = events.get(timeout=_POLL_S)
            except queue.Empty:
                continue
            if kind == "event":
                ctx.events.append(value)
                yield value
            elif kind == "raise":
                raise value
            else:
                result: ResearchResult = value
                break
        if not ruled:
            # Research finished first: the verdict still decides.
            outcome = pending.outcome()
            if outcome.short_circuit is not None:
                del ctx.events[mark:]
            if (yield from _apply_guard(ctx, outcome, record)):
                return None
        return result
    finally:
        cancel.set()


def _record_stream(
    ctx: TurnContext,
    inner: Generator[agent_events.AgentEvent, None, ResearchResult],
) -> Generator[agent_events.AgentEvent, None, ResearchResult]:
    while True:
        try:
            event = next(inner)
        except StopIteration as stop:
            result: ResearchResult = stop.value
            return result
        ctx.events.append(event)
        yield event


def _terminal_error_event(result: ResearchResult) -> agent_events.ErrorEvent:
    if result.terminal_reason == "timeout":
        return agent_events.ErrorEvent(
            message="turn wall-clock exceeded",
            retryable=False,
            reason="turn_timeout",
        )
    return agent_events.ErrorEvent(
        message=result.error_message,
        retryable=result.error_retryable,
        reason=result.error_reason,
    )


def _finish(
    ctx: TurnContext,
    *,
    message: str,
    result: ResearchResult | None,
    record: Callable[[agent_events.AgentEvent], agent_events.AgentEvent],
) -> Iterator[agent_events.AgentEvent]:
    if not ctx.turn_start_emitted:
        yield record(
            agent_events.TurnStart(
                conversation_id=ctx.request.conversation_id,
                turn_id=ctx.turn_id,
                cached=False,
            )
        )
        ctx.turn_start_emitted = True
    outcome = _outcome(ctx, message=message, result=result)
    yield record(agent_events.PhaseStart(phase="answer"))
    if message:
        yield record(agent_events.MessageDelta(delta=message))
    yield record(
        agent_events.TurnRecordEvent(
            record=records.build(ctx, message=message, result=result, outcome=outcome)
        )
    )
    done = agent_events.Done(
        turn_id=ctx.turn_id,
        total_tool_calls=ctx.tool_call_count,
        total_dollars=round(ctx.dollars_spent, 6),
        elapsed_ms=ctx.elapsed_ms(),
    )
    ctx.events.append(done)
    ctx.deps.memory.commit(ctx)
    yield done


def _outcome(ctx: TurnContext, *, message: str, result: ResearchResult | None) -> str:
    """Coarse outcome tag for the turn record and the replay cache:
    `deflected` (system guard), `error`, `answered` (cites a government
    source), else `no_data`."""
    if result is None:
        return "deflected"
    if result.terminal_reason in ("error", "timeout"):
        return "error"
    cited = answer_check.gov_citations(message) or answer_check.dataset_citations(message)
    return "answered" if cited else "no_data"


__all__ = ["PipelineOutcome", "SystemHint", "run_turn", "run_turn_collected"]
