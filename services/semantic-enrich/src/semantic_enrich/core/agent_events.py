"""Typed SSE event payloads emitted by the agent loop.

The loop emits events via a callback; 5.2 wraps them in `event:
<type>\\ndata: <json>\\n\\n` SSE frames. Keeping the events as frozen
dataclasses in one place lets the CLI, the future HTTP surface, and
the harness (5.4) all consume the same shape without duplicating a
Union type.

`AgentEvent.to_sse_frame` renders the ` event: … / data: … ` form
directly so 5.2 doesn't need its own encoder. `from_sse_frame` on the
Union round-trips them for tests.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

EventType = Literal[
    "turn_start",
    "cache_hit",
    "retrieval_started",
    "datasets_ranked",
    "columns_ranked",
    "documents_listed",
    "sample_rows",
    "sql_generated",
    "sql_guarded",
    "sql_executed",
    "rows",
    "message_delta",
    "cost_update",
    "budget_exceeded",
    "turn_timeout",
    "tool_error",
    "done",
    "error",
    "phase_start",
    "triage_result",
    "reformulation",
    "verification",
    "plan_hint",
    "turn_record",
    "derivation",
    "suggestions",
    "source_search",
    "source_data",
    "calculation",
    "guard_result",
    "tool_result",
    "tool_started",
    "answer_check",
]

PhaseName = Literal["triage", "guard", "memory", "research", "verify", "answer"]


@dataclass(frozen=True)
class _EventBase:
    """Base for typed events. Subclasses set `type` as a class var so
    the value lives in the schema rather than requiring every event
    constructor to repeat it."""

    def to_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["type"] = self.event_type
        return payload

    def to_sse_frame(self) -> str:
        return (
            f"event: {self.event_type}\n"
            f"data: {json.dumps(self.to_dict(), default=str)}\n\n"
        )

    @property
    def event_type(self) -> EventType:  # pragma: no cover - overridden
        raise NotImplementedError


@dataclass(frozen=True)
class TurnStart(_EventBase):
    conversation_id: str
    turn_id: str
    cached: bool

    @property
    def event_type(self) -> EventType:
        return "turn_start"


@dataclass(frozen=True)
class CacheHit(_EventBase):
    cache_key_prefix: str

    @property
    def event_type(self) -> EventType:
        return "cache_hit"


@dataclass(frozen=True)
class RetrievalStarted(_EventBase):
    query: str
    k: int

    @property
    def event_type(self) -> EventType:
        return "retrieval_started"


@dataclass(frozen=True)
class DatasetsRanked(_EventBase):
    candidates: list[dict[str, Any]]
    # Max cosine similarity over the candidates (additive; None on
    # recordings that predate the field or when no candidates matched).
    top_similarity: float | None = field(default=None)

    @property
    def event_type(self) -> EventType:
        return "datasets_ranked"


@dataclass(frozen=True)
class ColumnsRanked(_EventBase):
    package_ids: list[str]
    candidates: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "columns_ranked"


@dataclass(frozen=True)
class DocumentsListed(_EventBase):
    package_ids: list[str]
    documents: list[dict[str, Any]]
    # required_columns transparency (additive): docs the filter removed
    # and whether the filter matched nothing (full list returned).
    filtered_out: list[dict[str, Any]] | None = field(default=None)
    required_columns_unsatisfiable: bool = field(default=False)

    @property
    def event_type(self) -> EventType:
        return "documents_listed"


@dataclass(frozen=True)
class SampleRows(_EventBase):
    package_id: str
    rows: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "sample_rows"


@dataclass(frozen=True)
class SqlGenerated(_EventBase):
    sql: str
    rationale: str

    @property
    def event_type(self) -> EventType:
        return "sql_generated"


@dataclass(frozen=True)
class SqlGuarded(_EventBase):
    accepted: bool
    reason: str | None
    sql_final: str
    dry_run_bytes: int | None

    @property
    def event_type(self) -> EventType:
        return "sql_guarded"


@dataclass(frozen=True)
class SqlExecuted(_EventBase):
    row_count: int
    bytes_billed: int
    elapsed_ms: int
    sample_rows: list[dict[str, Any]]
    # NULL-ratio advisory passthrough (additive, nullable).
    null_ratio_warning: dict[str, Any] | None = field(default=None)

    @property
    def event_type(self) -> EventType:
        return "sql_executed"


@dataclass(frozen=True)
class Rows(_EventBase):
    sql_call_id: str
    rows: list[dict[str, Any]]
    is_last: bool

    @property
    def event_type(self) -> EventType:
        return "rows"


@dataclass(frozen=True)
class MessageDelta(_EventBase):
    delta: str

    @property
    def event_type(self) -> EventType:
        return "message_delta"


@dataclass(frozen=True)
class CostUpdate(_EventBase):
    tokens_in_total: int
    tokens_out_total: int
    dollars_spent: float

    @property
    def event_type(self) -> EventType:
        return "cost_update"


@dataclass(frozen=True)
class BudgetExceeded(_EventBase):
    which: Literal["tool_calls", "sql_executions", "dollars"]
    value: float
    cap: float

    @property
    def event_type(self) -> EventType:
        return "budget_exceeded"


@dataclass(frozen=True)
class TurnTimeout(_EventBase):
    elapsed_ms: int
    cap_ms: int

    @property
    def event_type(self) -> EventType:
        return "turn_timeout"


@dataclass(frozen=True)
class ToolError(_EventBase):
    tool: str
    message: str

    @property
    def event_type(self) -> EventType:
        return "tool_error"


@dataclass(frozen=True)
class Done(_EventBase):
    turn_id: str
    total_tool_calls: int
    total_dollars: float
    elapsed_ms: int

    @property
    def event_type(self) -> EventType:
        return "done"


@dataclass(frozen=True)
class ErrorEvent(_EventBase):
    message: str
    retryable: bool
    reason: str | None = field(default=None)

    @property
    def event_type(self) -> EventType:
        return "error"


# ── pipeline (v2) additive events ──
# Declared as a set so the phase PRs that populate them share one
# schema. All are optional for consumers: the web app's SSE handler
# skips unknown event types.


@dataclass(frozen=True)
class PhaseStart(_EventBase):
    phase: PhaseName

    @property
    def event_type(self) -> EventType:
        return "phase_start"


@dataclass(frozen=True)
class TriageResult(_EventBase):
    category: str
    confidence: float
    elapsed_ms: int
    enforced: bool
    # Additive: the source the turn was routed to (triage.SOURCES).
    source: str = field(default="mixed")
    source_confidence: float = field(default=0.0)

    @property
    def event_type(self) -> EventType:
        return "triage_result"


@dataclass(frozen=True)
class Reformulation(_EventBase):
    original_query: str
    reformulated_query: str
    top_similarity_before: float | None

    @property
    def event_type(self) -> EventType:
        return "reformulation"


@dataclass(frozen=True)
class Verification(_EventBase):
    fits: bool
    action: str
    confidence: float
    reason: str
    enforced: bool
    # Which check produced this verdict: "fit" (the answer-fit checker)
    # or "magnitude" (the deterministic numeric plausibility gate).
    # Additive with a default so recordings predating the field load as
    # fit checks; consumers of the fits-rate metric filter on it.
    kind: str = field(default="fit")

    @property
    def event_type(self) -> EventType:
        return "verification"


@dataclass(frozen=True)
class PlanHint(_EventBase):
    records_used: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "plan_hint"


@dataclass(frozen=True)
class TurnRecordEvent(_EventBase):
    """Carries the full turn-record JSON. The record schema is owned by
    the memory phase; until it lands the pipeline emits the minimal
    skeleton it can assemble from the turn context."""

    record: dict[str, Any]

    @property
    def event_type(self) -> EventType:
        return "turn_record"


@dataclass(frozen=True)
class DerivationEvent(_EventBase):
    """A curated 'how I got this number' record for a numeric answer.

    The projection of a captured `Derivation` a user would want to audit
    — source, computation, scope, value, units, and any suspect flags —
    deliberately omitting the raw SQL and row content (an operator
    concern, already on the trace). Additive and purely informational:
    a consumer that skips it loses nothing."""

    dataset_titles: list[str]
    source_packages: list[str]
    aggregation: str
    value_columns: list[str]
    scope: str
    row_count: int
    source_row_estimate: int
    result_value: float | None
    result_label: str | None
    unit_scale: str
    unit_source: str
    flags: list[str]

    @property
    def event_type(self) -> EventType:
        return "derivation"


@dataclass(frozen=True)
class Suggestions(_EventBase):
    """Deterministic next-step offers for a turn that could not answer.

    Each item is `{kind, label, question, package_ids}`: the label is
    button text, the question is sent verbatim as the next turn, and
    `package_ids` becomes that turn's `scope_package_ids`. Composed, not
    model-authored, so the wording and the scope are decided in one
    place and testable without a browser.

    Additive and emit-only — same contract posture as `DerivationEvent`.
    A consumer that ignores it loses nothing, and a turn with no offers
    emits no event at all rather than an empty one."""

    items: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "suggestions"


@dataclass(frozen=True)
class ToolStarted(_EventBase):
    """A tool call is starting; `label` is one line for the user
    ("Searching government websites: …"). Emit-only progress."""

    tool: str
    label: str

    @property
    def event_type(self) -> EventType:
        return "tool_started"


@dataclass(frozen=True)
class SourceSearch(_EventBase):
    """A search over a live statistical source (StatCan WDS today).

    Each candidate is `{table_id, product_id, title, frequency, start,
    end, current, url}`. Additive and emit-only, like `Suggestions`."""

    source: str
    query: str
    candidates: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "source_search"


@dataclass(frozen=True)
class SourceData(_EventBase):
    """Series values read live from a statistical source.

    `request` is the exact call made (table, coordinates, period window)
    so the user can reproduce it; `rows` are flat `{series, period,
    value, unit, scalar}` records the evidence table renders as-is."""

    source: str
    table_id: str
    title: str
    url: str
    request: dict[str, Any]
    row_count: int
    rows: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "source_data"


@dataclass(frozen=True)
class Calculation(_EventBase):
    """Arithmetic the answer relies on: `[{label, expression, value}]`,
    `value` null where the expression was refused."""

    items: list[dict[str, Any]]

    @property
    def event_type(self) -> EventType:
        return "calculation"


@dataclass(frozen=True)
class GuardResult(_EventBase):
    """The system guard's ruling. `blocked` is the only refusal path:
    questions about MapleQuery itself (model, prompt, tools,
    internals). `method` is "pattern", "model" or "fail_open"."""

    blocked: bool
    method: str
    elapsed_ms: int
    reason: str = ""

    @property
    def event_type(self) -> EventType:
        return "guard_result"


@dataclass(frozen=True)
class ToolResult(_EventBase):
    """One tool call's outcome as the research loop saw it: status,
    the coverage block the tool reported (core.coverage), and the URLs
    it returned for citing. Emitted for every call, so the trace and
    the eval harness read coverage without parsing tool payloads."""

    tool: str
    source: str
    status: str
    coverage: dict[str, Any] | None = None
    urls: list[str] = field(default_factory=list)

    @property
    def event_type(self) -> EventType:
        return "tool_result"


@dataclass(frozen=True)
class AnswerCheck(_EventBase):
    """What the answer post-pass did: links stripped (not returned by
    a tool and not on the government allowlist), numbers it could not
    find in this turn's tool outputs, sentences dropped after the one
    repair attempt, absolute wording scoped, and the code-rendered
    coverage line."""

    links_stripped: list[str] = field(default_factory=list)
    unsupported_numbers: list[str] = field(default_factory=list)
    repaired: bool = False
    sentences_dropped: int = 0
    absolutes_scoped: int = 0
    coverage_line: str = ""
    citations: int = 0

    @property
    def event_type(self) -> EventType:
        return "answer_check"


AgentEvent = (
    TurnStart
    | CacheHit
    | RetrievalStarted
    | DatasetsRanked
    | ColumnsRanked
    | DocumentsListed
    | SampleRows
    | SqlGenerated
    | SqlGuarded
    | SqlExecuted
    | Rows
    | MessageDelta
    | CostUpdate
    | BudgetExceeded
    | TurnTimeout
    | ToolError
    | Done
    | ErrorEvent
    | PhaseStart
    | TriageResult
    | Reformulation
    | Verification
    | PlanHint
    | TurnRecordEvent
    | DerivationEvent
    | Suggestions
    | SourceSearch
    | SourceData
    | Calculation
    | GuardResult
    | ToolResult
    | ToolStarted
    | AnswerCheck
)


_EVENT_CLASSES: dict[str, type[_EventBase]] = {
    "tool_started": ToolStarted,
    "turn_start": TurnStart,
    "cache_hit": CacheHit,
    "retrieval_started": RetrievalStarted,
    "datasets_ranked": DatasetsRanked,
    "columns_ranked": ColumnsRanked,
    "documents_listed": DocumentsListed,
    "sample_rows": SampleRows,
    "sql_generated": SqlGenerated,
    "sql_guarded": SqlGuarded,
    "sql_executed": SqlExecuted,
    "rows": Rows,
    "message_delta": MessageDelta,
    "cost_update": CostUpdate,
    "budget_exceeded": BudgetExceeded,
    "turn_timeout": TurnTimeout,
    "tool_error": ToolError,
    "done": Done,
    "error": ErrorEvent,
    "phase_start": PhaseStart,
    "triage_result": TriageResult,
    "reformulation": Reformulation,
    "verification": Verification,
    "plan_hint": PlanHint,
    "turn_record": TurnRecordEvent,
    "derivation": DerivationEvent,
    "suggestions": Suggestions,
    "source_search": SourceSearch,
    "source_data": SourceData,
    "calculation": Calculation,
    "guard_result": GuardResult,
    "tool_result": ToolResult,
    "answer_check": AnswerCheck,
}


def from_sse_frame(frame: str) -> AgentEvent:
    """Parse a single SSE frame back into an event. Round-trips
    `to_sse_frame`. Used by tests + the cache replay path so recorded
    events stay first-class values rather than opaque strings."""
    lines = [line for line in frame.strip().splitlines() if line.strip()]
    event_line = next(
        (line for line in lines if line.startswith("event:")), None
    )
    data_line = next(
        (line for line in lines if line.startswith("data:")), None
    )
    if event_line is None or data_line is None:
        raise ValueError(f"malformed sse frame: {frame!r}")
    event_type = event_line.removeprefix("event:").strip()
    payload = json.loads(data_line.removeprefix("data:").strip())
    payload.pop("type", None)
    cls = _EVENT_CLASSES.get(event_type)
    if cls is None:
        raise ValueError(f"unknown event type: {event_type!r}")
    return cls(**payload)  # type: ignore[return-value]
