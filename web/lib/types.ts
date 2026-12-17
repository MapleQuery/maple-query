import { z } from "zod";

// ---------------------------------------------------------------------------
// History (client-supplied conversation transcript for POST /chat).
// Shape mirrors agent-service's request contract.
// ---------------------------------------------------------------------------

export const HistoryMessageSchema = z.union([
  z.object({ role: z.literal("user"), content: z.string() }),
  z.object({
    role: z.literal("assistant"),
    content: z.string().nullable().default(""),
    tool_calls: z.array(z.unknown()).optional(),
  }),
  z.object({
    role: z.literal("tool"),
    tool_call_id: z.string(),
    content: z.string(),
  }),
  z.object({
    role: z.literal("system"),
    content: z.string(),
    mq_summary: z.boolean().optional(),
  }),
]);
export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

export interface ChatRequest {
  conversation_id: string;
  question: string;
  history: HistoryMessage[];
  /** Client-held turn records echoed back so the server-side memory
   * phase (replay skip-hints, clarify follow-ups) can use them. */
  turn_records?: Record<string, unknown>[];
  /** Narrows the turn to specific datasets — set when the user accepts
   * a suggestion. Validated server-side; a malformed scope degrades to
   * an ordinary unscoped turn rather than an error. */
  scope_package_ids?: string[];
}

// ---------------------------------------------------------------------------
// SSE event schema. Matches services/semantic-enrich core/agent_events.py.
// Every payload is validated at runtime; a malformed frame is dropped, not
// fatal.
// ---------------------------------------------------------------------------

const RowsShape = z.array(z.record(z.unknown()));

const TurnStart = z.object({
  conversation_id: z.string(),
  turn_id: z.string(),
  cached: z.boolean(),
});

const CacheHit = z.object({ cache_key_prefix: z.string() });

const RetrievalStarted = z.object({
  query: z.string(),
  k: z.number(),
});

const DatasetCandidate = z.object({
  package_id: z.string(),
  title: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  distance: z.number().nullable().optional(),
});
const DatasetsRanked = z.object({
  candidates: z.array(DatasetCandidate),
});

const ColumnCandidate = z.object({
  package_id: z.string(),
  column_name: z.string(),
  description: z.string().nullable().optional(),
  distance: z.number().nullable().optional(),
});
const ColumnsRanked = z.object({
  package_ids: z.array(z.string()),
  candidates: z.array(ColumnCandidate),
});

const SampleRows = z.object({
  package_id: z.string(),
  rows: RowsShape,
});

const SqlGenerated = z.object({
  sql: z.string(),
  rationale: z.string(),
});

const SqlGuarded = z.object({
  accepted: z.boolean(),
  reason: z.string().nullable(),
  sql_final: z.string(),
  dry_run_bytes: z.number().nullable(),
});

const SqlExecuted = z.object({
  row_count: z.number(),
  bytes_billed: z.number().nullable(),
  elapsed_ms: z.number().nullable(),
  sample_rows: RowsShape.optional().default([]),
});

const Rows = z.object({
  sql_call_id: z.string().optional(),
  rows: RowsShape,
  is_last: z.boolean(),
});

const MessageDelta = z.object({ delta: z.string() });

const CostUpdate = z.object({
  tokens_in_total: z.number(),
  tokens_out_total: z.number(),
  dollars_spent: z.number(),
});

const BudgetExceeded = z.object({
  which: z.enum(["tool_calls", "sql_executions", "dollars"]),
  value: z.number(),
  cap: z.number(),
});

const ToolStarted = z.object({
  tool: z.string(),
  label: z.string(),
});

const TurnTimeout = z.object({
  elapsed_ms: z.number(),
  cap_ms: z.number(),
});

const ToolError = z.object({
  tool: z.string(),
  message: z.string(),
});

const TurnRecord = z.object({
  record: z.record(z.unknown()),
});

const Derivation = z.object({
  dataset_titles: z.array(z.string()).default([]),
  source_packages: z.array(z.string()).default([]),
  aggregation: z.string(),
  value_columns: z.array(z.string()).default([]),
  scope: z.string().default(""),
  row_count: z.number(),
  source_row_estimate: z.number().default(0),
  result_value: z.number().nullable(),
  result_label: z.string().nullable(),
  unit_scale: z.string(),
  unit_source: z.string(),
  flags: z.array(z.string()).default([]),
});

const Suggestion = z.object({
  kind: z.string(),
  label: z.string(),
  question: z.string(),
  package_ids: z.array(z.string()).default([]),
});

const Suggestions = z.object({
  items: z.array(Suggestion).default([]),
});

const SourceCandidate = z.object({
  product_id: z.number().optional(),
  table_id: z.string().default(""),
  title: z.string().nullable().optional(),
  frequency: z.string().nullable().optional(),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  current: z.boolean().optional(),
  url: z.string(),
});

const SourceSearch = z.object({
  source: z.string(),
  query: z.string(),
  candidates: z.array(SourceCandidate).default([]),
});

const SourceData = z.object({
  source: z.string(),
  table_id: z.string(),
  title: z.string(),
  url: z.string(),
  request: z.record(z.unknown()).default({}),
  row_count: z.number(),
  rows: RowsShape.default([]),
});

/** One tool call's outcome; `coverage` is what the tool read (period,
 * last update, complete or partial). Only coverage is used here: it is
 * attached to the `source_data` frame it describes. */
const ToolResult = z.object({
  tool: z.string(),
  source: z.string().default(""),
  status: z.string().default(""),
  coverage: z.record(z.unknown()).nullable().optional(),
  urls: z.array(z.string()).default([]),
});

const Calculation = z.object({
  items: z
    .array(
      z.object({
        label: z.string(),
        expression: z.string(),
        value: z.number().nullable(),
      }),
    )
    .default([]),
});

const Done = z.object({
  turn_id: z.string(),
  total_tool_calls: z.number(),
  total_dollars: z.number(),
  elapsed_ms: z.number(),
});

const ErrorEvt = z.object({
  message: z.string(),
  retryable: z.boolean(),
});

export const AgentEventSchemas = {
  turn_start: TurnStart,
  cache_hit: CacheHit,
  retrieval_started: RetrievalStarted,
  datasets_ranked: DatasetsRanked,
  columns_ranked: ColumnsRanked,
  sample_rows: SampleRows,
  sql_generated: SqlGenerated,
  sql_guarded: SqlGuarded,
  sql_executed: SqlExecuted,
  rows: Rows,
  message_delta: MessageDelta,
  cost_update: CostUpdate,
  budget_exceeded: BudgetExceeded,
  turn_timeout: TurnTimeout,
  tool_started: ToolStarted,
  tool_error: ToolError,
  turn_record: TurnRecord,
  derivation: Derivation,
  suggestions: Suggestions,
  source_search: SourceSearch,
  source_data: SourceData,
  tool_result: ToolResult,
  calculation: Calculation,
  done: Done,
  error: ErrorEvt,
} as const;

export type AgentEventName = keyof typeof AgentEventSchemas;

export type AgentEvent = {
  [K in AgentEventName]: { name: K; payload: z.infer<(typeof AgentEventSchemas)[K]> };
}[AgentEventName];

export type DoneEvent = z.infer<typeof Done>;
export type ErrorEvent = z.infer<typeof ErrorEvt>;
export type DatasetCandidateT = z.infer<typeof DatasetCandidate>;
export type ColumnCandidateT = z.infer<typeof ColumnCandidate>;
export type DerivationT = z.infer<typeof Derivation>;
export type SuggestionT = z.infer<typeof Suggestion>;
export type SourceCandidateT = z.infer<typeof SourceCandidate>;

// ---------------------------------------------------------------------------
// REST endpoints
// ---------------------------------------------------------------------------

export interface DatasetSummary {
  package_id: string;
  title: string;
  summary: string;
  grain?: string | null;
  measures?: string[] | null;
  dimensions?: string[] | null;
  date_range_start?: string | null;
  date_range_end?: string | null;
  distance?: number | null;
}

export interface DatasetsResponse {
  datasets: DatasetSummary[];
  total: number;
}

export interface ColumnInfo {
  column_name: string;
  semantic_type?: string | null;
  description?: string | null;
  sample_values?: unknown[] | null;
}

export interface ColumnsResponse {
  package_id: string;
  columns: ColumnInfo[];
}

export interface DocumentInfo {
  document_id: string;
  title?: string | null;
  source_url: string;
  file_format: string;
  language: string;
  row_count?: number | null;
  published_date?: string | null;
  is_representative?: boolean;
}

export interface DocumentsResponse {
  package_id: string;
  documents: DocumentInfo[];
}

export type SqlRunStatus =
  | "ok"
  | "guard_rejected"
  | "column_not_in_doc"
  | "budget_exceeded"
  | "execution_error";

export interface SqlRunResponse {
  status: SqlRunStatus;
  reason: string | null;
  sql_final: string;
  rows: Record<string, unknown>[];
  row_count: number;
  bytes_billed: number | null;
  elapsed_ms: number | null;
  truncated?: boolean;
}

// ── Politician profiles (agent-service /politicians) ──
// Plain interfaces: these are REST payloads, not stream events, so they
// are not zod-validated (same as the /datasets payloads above).

export type CoverageStatus =
  | "ingested"
  | "stale"
  | "error"
  | "not_published"
  | "blocked"
  | "pending";

export interface PoliticianCard {
  slug: string;
  display_name: string;
  current_title: string;
  jurisdiction: string;
  jurisdiction_name: string;
  level: string;
  party: string | null;
  in_office_since: string | null;
  records: number;
  categories: Record<string, { status: CoverageStatus; records: number }>;
}

export interface PoliticiansResponse {
  politicians: PoliticianCard[];
  categories: Record<string, string>;
}

export interface ProfileSource {
  source_key: string;
  publisher: string;
  status: CoverageStatus;
  status_meaning: string;
  reason: string | null;
  url: string;
  records: number | null;
  earliest_date: string | null;
  latest_date: string | null;
  next_expected: string | null;
}

export interface ProfileCategory {
  label: string;
  status: CoverageStatus;
  records: number;
  latest_date: string | null;
  sources: ProfileSource[];
}

export interface ProfileRecord {
  category: string;
  record_type: string;
  office: string | null;
  event_date: string | null;
  period_start: string | null;
  period_end: string | null;
  fiscal_year: string | null;
  amount_cad: string | null;
  is_cumulative: boolean;
  title: string;
  counterparty: string | null;
  location: string | null;
  details: string | null;
  source_publisher: string;
  source_url: string;
  source_key: string;
}

export interface ProfileTotal {
  category: string;
  record_type: string;
  office: string | null;
  records: number;
  summed_records: number;
  total_cad: string | null;
  cumulative_records: number;
  first_date: string | null;
  last_date: string | null;
}

export interface PoliticianProfile {
  person: {
    slug: string;
    display_name: string;
    current_title: string;
    jurisdiction_name: string;
    party: string | null;
    in_office_since: string | null;
    official_profile_url: string;
    notes: string | null;
  };
  terms: {
    term_id: string;
    office: string;
    title: string;
    start_date: string;
    end_date: string | null;
    party: string | null;
    district: string | null;
    source_url: string;
  }[];
  categories: Record<string, ProfileCategory>;
  category_labels: Record<string, string>;
  status_meaning: Record<string, string>;
  totals: ProfileTotal[];
  records: Record<string, ProfileRecord[]>;
}
