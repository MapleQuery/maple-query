"""The research phase: one model/tool loop on the OpenAI Responses API.

- Every enabled tool (`tool_registry`) is visible on every call; there
  is no source routing.
- Calls chain with `previous_response_id`, so reasoning carries across
  tool rounds and each request sends only the new tool outputs.
- Budgets (tool calls, wall clock) are charged through `TurnContext`.
- Best effort is enforced in code: an answer with no link to a
  government source this turn gets one more pass with
  `search_government_web` forced, so a turn never ends on model memory.
- Each tool result's `coverage` block, its URLs and its JSON text are
  kept on the trace for the answer post-pass (`answer_check`).

Returns a `ResearchResult`; the orchestrator owns the terminal events.
"""

from __future__ import annotations

import contextvars
import json
from collections.abc import Generator, Iterable
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import date
from functools import partial
from typing import Any, Literal

from semantic_enrich.clients.openai import ChatToolCall, ResponsesResult
from semantic_enrich.core import agent_events, agent_tools, tool_registry
from semantic_enrich.core.agent import answer_check
from semantic_enrich.core.agent.derivation import build_derivation
from semantic_enrich.core.agent.phases import (
    ResearchResult,
    SystemHint,
    TurnContext,
)
from semantic_enrich.core.coverage import from_result
from semantic_enrich.core.gov_domains import is_gov_url
from semantic_enrich.core.sql_header_alias import extract_json_path_columns
from semantic_enrich.providers.logging import get_logger

_LOG = get_logger("semantic_enrich.agent.research")

# Cap on tool-result JSON kept per call for the post-pass number corpus.
_TOOL_TEXT_CAP = 200_000

_NUDGE_LINK = (
    "Rewrite the answer so every fact carries its source link, copied verbatim from this "
    "turn's tool results (`cite_as` / `url`). Change nothing else."
)
_NUDGE_CITE = (
    "Your answer does not cite any official government source read this turn. Search "
    "official government pages now (search_government_web) and answer from what they say, "
    "citing them. If they do not answer the exact question, give the closest official "
    "facts and say plainly what is and is not covered."
)
_NUDGE_TIME = (
    "Time is up for research. Do not call tools. Write the best answer now from what the "
    "tools returned, citing them, and say in one short clause what was not checked."
)
_NUDGE_BUDGET = (
    "You've reached the tool-call budget. Stop calling tools and give the best answer you "
    "can from what the tools returned, citing them, and say plainly what is not covered."
)


def _instructions(ctx: TurnContext, hints: list[SystemHint]) -> str:
    parts = [
        ctx.deps.system_prompt,
        # Per turn, not in the prompt template: the prompt bytes key the
        # replay cache and must not change daily.
        f"Today is {date.today().isoformat()}. Interpret 'now', 'current', 'last year' "
        "and 'the last decade' from this date and the latest period the data has.",
    ]
    if hints:
        parts.append("\n".join(h.text for h in hints))
    return "\n\n".join(parts)


def _input_messages(ctx: TurnContext) -> list[dict[str, Any]]:
    msgs: list[dict[str, Any]] = []
    for m in ctx.history_messages:
        role = m.get("role")
        content = m.get("content")
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            msgs.append({"role": role, "content": content})
    msgs.append({"role": "user", "content": ctx.request.question})
    return msgs


def _charge(ctx: TurnContext, r: ResponsesResult) -> agent_events.CostUpdate:
    return ctx.charge_model_call(tokens_in=r.tokens_in, tokens_out=r.tokens_out, cached_in=r.cached_tokens)


def has_gov_citation(text: str, ctx: TurnContext) -> bool:
    """A link in the answer to a government URL some tool returned."""
    if answer_check.dataset_citations(text):
        return True
    returned = {answer_check.canon_url(u) for u in ctx.state.returned_urls}
    return any(answer_check.canon_url(u) in returned for u in answer_check.gov_citations(text))


def run(
    ctx: TurnContext, *, hints: list[SystemHint]
) -> Generator[agent_events.AgentEvent, None, ResearchResult]:
    deps = ctx.deps
    settings = deps.settings
    tool_ctx = agent_tools.ToolContext(
        bq=deps.bq,
        openai_client=deps.openai_client,
        settings=settings,
        state=ctx.state,
        emit=lambda _event: None,
        trace_parent=deps.trace_parent,
    )
    instructions = _instructions(ctx, hints)
    pending: list[dict[str, Any]] = _input_messages(ctx)
    previous_id: str | None = None
    tool_choice: str | dict[str, Any] = "auto"
    budget_forced = False
    cite_forced = False
    rescued = False
    rounds = 0
    has_web = tool_registry.get("search_government_web") is not None

    while True:
        over = ctx.check_wallclock()
        if over is not None:
            elapsed_ms, cap_ms = over
            yield agent_events.TurnTimeout(elapsed_ms=elapsed_ms, cap_ms=cap_ms)
            if budget_forced or previous_id is None:
                return _result(ctx, answer="", reason="timeout")
            # Out of time with research in hand: one last call, no tools,
            # to answer from what was read (best effort, not an error).
            pending = [*pending, {"role": "user", "content": _NUDGE_BUDGET}]
            tool_choice = "none"
            budget_forced = True

        if (
            not budget_forced
            and previous_id is not None
            and ctx.elapsed_ms() / 1000.0 >= settings.agent_research_soft_seconds
        ):
            # Soft deadline: answer from what research has gathered.
            pending = [*pending, {"role": "user", "content": _NUDGE_TIME}]
            tool_choice = "none"
            budget_forced = True

        tools = agent_tools.responses_tool_schemas(settings)
        try:
            resp = deps.openai_client.respond(
                model=settings.agent_research_model,
                instructions=instructions,
                input=pending,
                previous_response_id=previous_id,
                tools=tools,
                tool_choice=tool_choice,
                parallel_tool_calls=settings.agent_parallel_tool_calls > 1,
                # The wrap-up writes from gathered evidence: low effort.
                reasoning_effort="low" if budget_forced else settings.agent_reasoning_effort,
                max_output_tokens=settings.agent_research_max_output_tokens,
                timeout_s=_call_timeout(ctx),
            )
        except Exception as exc:
            _LOG.error("respond_failed", error=str(exc)[:500])
            if previous_id is not None and not rescued:
                # Research is in hand: one rescue call, no tools, to
                # answer from it rather than fail the turn.
                rescued = True
                budget_forced = True
                pending = [*pending, {"role": "user", "content": _NUDGE_BUDGET}]
                tool_choice = "none"
                continue
            result = _result(ctx, answer="", reason="error")
            result.error_message = str(exc)
            result.error_retryable = _is_openai_retryable(exc)
            result.error_reason = "openai_error"
            return result

        rounds += 1
        # One line per research model call: with `turn_finished` this
        # shows in Cloud Logging whether a turn kept calling the model.
        _LOG.info(
            "research_call",
            round=rounds,
            tokens_in=resp.tokens_in,
            tokens_out=resp.tokens_out,
            tool_calls=len(resp.tool_calls),
            elapsed_ms=ctx.elapsed_ms(),
        )
        yield _charge(ctx, resp)
        previous_id = resp.response_id or previous_id
        ctx.trace.last_response_id = previous_id
        tool_choice = "auto"

        if not resp.tool_calls:
            text = resp.text or ""
            if (
                has_web
                and not budget_forced
                and not cite_forced
                and not has_gov_citation(text, ctx)
                and ctx.check_wallclock() is None
            ):
                # Best effort, in code: no turn ends on model memory.
                cite_forced = True
                ctx.trace.cite_forced = True
                if any(is_gov_url(u) for u in ctx.state.returned_urls):
                    # A tool already returned government sources: ask for
                    # the links, not another paid search.
                    pending = [{"role": "user", "content": _NUDGE_LINK}]
                    tool_choice = "none"
                else:
                    pending = [{"role": "user", "content": _NUDGE_CITE}]
                    tool_choice = {"type": "function", "name": "search_government_web"}
                continue
            return _result(
                ctx,
                answer=text,
                reason="budget_forced" if budget_forced else "final_answer",
            )

        if budget_forced:
            # The model called tools after being told to stop; answer
            # each call and insist once more by refusing tools entirely.
            pending = [_budget_refusal(tc) for tc in resp.tool_calls]
            pending.append({"role": "user", "content": _NUDGE_BUDGET})
            tool_choice = "none"
            continue

        if deps.cancel is not None:
            # The caller left while the model was answering: run no tools.
            deps.cancel.raise_if_cancelled()
        remaining = ctx.remaining_tool_calls()
        batch = resp.tool_calls[: max(0, remaining)]
        refused = resp.tool_calls[max(0, remaining) :]
        outputs: list[dict[str, Any]] = []
        for tc in batch:
            yield agent_events.ToolStarted(tool=tc.name, label=progress_label(tc.name, tc.arguments))
        deadline_s = max(
            5.0,
            settings.agent_turn_timeout_seconds - _WRAP_UP_RESERVE_S - ctx.elapsed_ms() / 1000.0,
        )
        for tc, tool_msg, tool_events, payload in _execute_batch(
            batch=batch, ctx=tool_ctx, deadline_s=deadline_s
        ):
            yield from tool_events
            outputs.append({"type": "function_call_output", "call_id": tc.id, "output": tool_msg})
            yield _record_trace(ctx, tc=tc, result=payload)
        ctx.charge_tool_calls(len(batch))
        for tc in refused:
            outputs.append(_budget_refusal(tc))
        over_dollars = ctx.dollars_spent >= settings.agent_max_turn_dollars
        if refused or ctx.remaining_tool_calls() <= 0 or over_dollars:
            if over_dollars and not refused and ctx.remaining_tool_calls() > 0:
                yield agent_events.BudgetExceeded(
                    which="dollars",
                    value=round(ctx.dollars_spent, 4),
                    cap=settings.agent_max_turn_dollars,
                )
            else:
                yield agent_events.BudgetExceeded(
                    which="tool_calls",
                    value=ctx.tool_call_count + len(refused),
                    cap=settings.agent_max_tool_calls,
                )
            outputs.append({"role": "user", "content": _NUDGE_BUDGET})
            tool_choice = "none"
            budget_forced = True
        pending = outputs


# Seconds kept back from the hard wall clock for the wrap-up answer and
# the post-pass, so a turn never ends empty for lack of time.
_WRAP_UP_RESERVE_S = 25.0


def _fallback_answer(ctx: TurnContext) -> str:
    """Deterministic answer from the sources this turn read, for when no
    model-written answer came back in time."""
    seen: set[str] = set()
    lines: list[str] = []
    for cov in ctx.trace.coverages:
        if not cov.url or not is_gov_url(cov.url) or cov.url in seen:
            continue
        seen.add(cov.url)
        label = cov.dataset or cov.url
        when = cov.period or cov.as_of
        lines.append(f"- [{label}]({cov.url})" + (f" ({when})" if when else ""))
        if len(lines) >= 5:
            break
    if not lines:
        return ""
    return (
        "I ran out of time before I could write a full answer. These official sources I read "
        "cover your question:\n\n" + "\n".join(lines)
    )


def _call_timeout(ctx: TurnContext) -> float:
    """Per-call deadline: the configured ceiling, shrunk to what is left
    of the turn's wall clock (never below 15 s, so the wrap-up can run)."""
    settings = ctx.deps.settings
    left = settings.agent_turn_timeout_seconds - ctx.elapsed_ms() / 1000.0
    return max(15.0, min(settings.agent_research_call_timeout_s, left))


def progress_label(tool: str, args: dict[str, Any]) -> str:
    """One line a person can read while the tool runs."""
    a = args or {}

    def short(v: Any, n: int = 70) -> str:
        t = str(v or "").strip()
        return t if len(t) <= n else t[: n - 1] + "…"

    if tool == "search_government_web":
        return f"Searching government websites: {short(a.get('query'))}"
    if tool == "fetch_gov_document":
        host = str(a.get("url") or "").split("//", 1)[-1].split("/", 1)[0]
        return f"Reading {host or 'an official page'}"
    if tool == "search_statcan_tables":
        return f"Searching Statistics Canada tables: {short(a.get('query'))}"
    if tool in ("describe_statcan_table", "get_statcan_data"):
        pid = a.get("product_id") or a.get("table_id") or ""
        verb = "Reading" if tool == "get_statcan_data" else "Opening"
        return f"{verb} Statistics Canada table {pid}".rstrip()
    if tool.startswith(("search_open_canada", "describe_open_canada", "query_open_canada")):
        return "Searching open.canada.ca records"
    if tool == "calculate":
        return "Calculating"
    if tool in ("find_bills", "find_votes", "find_members", "person_record") or "parl" in tool:
        return "Searching Parliament records"
    return f"Running {tool.replace('_', ' ')}"


def _budget_refusal(tc: ChatToolCall) -> dict[str, Any]:
    return {
        "type": "function_call_output",
        "call_id": tc.id,
        "output": json.dumps(
            {
                "status": "budget_exceeded",
                "message": "Tool-call budget exhausted; this call was not executed.",
            }
        ),
    }


def _result(
    ctx: TurnContext,
    *,
    answer: str,
    reason: Literal["final_answer", "budget_forced", "error", "timeout"],
) -> ResearchResult:
    if not answer.strip():
        fallback = _fallback_answer(ctx)
        if fallback:
            # Time or the model ran out, but official sources were read:
            # never end empty. The post-pass still checks this text.
            answer, reason = fallback, "budget_forced"
    return ResearchResult(
        candidate_answer=answer,
        terminal_reason=reason,
        sql_runs=list(ctx.trace.sql_runs),
        packages_cited=list(ctx.trace.packages_researched),
        columns_referenced=list(ctx.trace.columns_referenced),
        derivations=list(ctx.trace.derivations),
    )


def _record_trace(
    ctx: TurnContext,
    *,
    tc: ChatToolCall,
    result: dict[str, Any] | None,
) -> agent_events.ToolResult:
    """Fold one tool call's outcome into the turn trace and return the
    `tool_result` event for the stream."""
    status = str(result.get("status", "ok")) if result else "tool_error"
    source = agent_tools.tool_source(tc.name)
    ctx.trace.tool_calls.append({"tool": tc.name, "status": status})
    urls: list[str] = []
    cov = None
    if result is not None:
        text = json.dumps(result, default=str)
        ctx.trace.tool_texts.append(text[:_TOOL_TEXT_CAP])
        found = answer_check.urls_in(result)
        ctx.state.returned_urls.update(found)
        urls = sorted(u for u in found if is_gov_url(u))[:20]
        cov = from_result(result)
        if cov is not None and status == "ok":
            ctx.trace.coverages.append(cov)
        rows = result.get("row_count")
        if rows is None:
            rows = result.get("group_count")
        if rows is None and isinstance(result.get("findings"), list):
            rows = len(result["findings"])
        if rows is None and status == "ok" and tc.name == "fetch_gov_document":
            rows = 1
        if tc.name == "run_sql":
            _record_sql(ctx, tc=tc, result=result, status=status)
        elif status == "ok" and source not in ("calculator", ""):
            ctx.trace.sql_runs.append(
                {
                    "sql": f"{tc.name} {json.dumps(tc.arguments, sort_keys=True, default=str)[:500]}",
                    "status": status,
                    "row_count": rows,
                    "null_ratio_warning": None,
                    "source": source,
                    "table_id": result.get("table_id") or result.get("resource_id") or tc.name,
                    "title": result.get("title") or tc.name,
                }
            )
        if tc.name == "list_documents":
            for pid in tc.arguments.get("package_ids") or []:
                if isinstance(pid, str) and pid not in ctx.trace.packages_researched:
                    ctx.trace.packages_researched.append(pid)
    return agent_events.ToolResult(
        tool=tc.name,
        source=source,
        status=status,
        coverage=cov.to_dict() if cov is not None else None,
        urls=urls,
    )


def _record_sql(ctx: TurnContext, *, tc: ChatToolCall, result: dict[str, Any], status: str) -> None:
    sql = str(tc.arguments.get("sql", ""))
    entry: dict[str, Any] = {
        "sql": sql,
        "status": status,
        "row_count": result.get("row_count"),
        "null_ratio_warning": result.get("null_ratio_warning"),
        "source": "warehouse",
    }
    if status == "ok" and ctx.deps.settings.agent_derivation_capture:
        derivs = build_derivation(sql=sql, result=result, state=ctx.state)
        entry["derivations"] = [d.to_dict() for d in derivs]
        ctx.trace.derivations.extend(derivs)
    ctx.trace.sql_runs.append(entry)
    for col in sorted(extract_json_path_columns(sql)):
        if col not in ctx.trace.columns_referenced:
            ctx.trace.columns_referenced.append(col)


def _execute_batch(
    *,
    batch: list[ChatToolCall],
    ctx: agent_tools.ToolContext,
    deadline_s: float | None = None,
) -> Iterable[tuple[ChatToolCall, str, list[agent_events.AgentEvent], dict[str, Any] | None]]:
    """Run a batch of tool calls concurrently; results come back in
    request order. Two `run_sql` calls in one batch serialize the whole
    batch (both charge the same budget and could race). A call still
    running at `deadline_s` is reported as not checked, so a slow page
    cannot hold the turn past its wall clock."""
    if not batch:
        return []
    run_sql_count = sum(1 for tc in batch if tc.name == "run_sql")
    if run_sql_count > 1:
        return [_run_one(tc=tc, ctx=ctx) for tc in batch]
    workers = max(len(batch), ctx.settings.agent_parallel_tool_calls, 1)
    pool = ThreadPoolExecutor(max_workers=workers)
    try:
        futures = [
            pool.submit(contextvars.copy_context().run, partial(_run_one, tc=tc, ctx=ctx)) for tc in batch
        ]
        wait(futures, timeout=deadline_s)
        out = []
        for tc, f in zip(batch, futures, strict=True):
            if f.done():
                out.append(f.result())
            else:
                _LOG.warning("tool_call_timed_out", tool=tc.name)
                msg = {"status": "timeout", "message": "Not checked: ran out of time for this call."}
                out.append((tc, json.dumps(msg), [], msg))
        return out
    finally:
        # Never block on a straggler; its result is simply not used.
        pool.shutdown(wait=False, cancel_futures=True)


def _run_one(
    *,
    tc: ChatToolCall,
    ctx: agent_tools.ToolContext,
) -> tuple[ChatToolCall, str, list[agent_events.AgentEvent], dict[str, Any] | None]:
    captured: list[agent_events.AgentEvent] = []
    scoped_ctx = agent_tools.ToolContext(
        bq=ctx.bq,
        openai_client=ctx.openai_client,
        settings=ctx.settings,
        state=ctx.state,
        emit=captured.append,
        trace_parent=ctx.trace_parent,
    )
    try:
        result = agent_tools.dispatch(ctx=scoped_ctx, tool_name=tc.name, args=tc.arguments)
        return tc, json.dumps(result, default=str), captured, result
    except agent_tools.InvalidToolArgsError as exc:
        captured.append(agent_events.ToolError(tool=tc.name, message=str(exc)))
        return tc, json.dumps({"status": "tool_error", "message": str(exc)}), captured, None
    except Exception as exc:  # a tool crash is a tool error for the model, not a dead turn
        _LOG.error("tool_crashed", tool=tc.name, error=str(exc)[:300])
        captured.append(agent_events.ToolError(tool=tc.name, message=f"internal_error: {exc}"))
        return tc, json.dumps({"status": "tool_error", "message": str(exc)}), captured, None


def _is_openai_retryable(exc: BaseException) -> bool:
    msg = str(exc).lower()
    if "rate" in msg and "limit" in msg:
        return True
    return "timeout" in msg or "temporarily" in msg
