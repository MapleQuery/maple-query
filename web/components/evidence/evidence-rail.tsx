"use client";

import * as React from "react";
import {
  Database,
  Columns3,
  Table,
  FileCode,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Sigma,
  AlertTriangle,
  Clock,
  CheckCircle2,
  BarChart3,
  ExternalLink,
} from "lucide-react";
import { DatasetCard } from "./dataset-card";
import { ColumnList } from "./column-list";
import { SqlBlock } from "./sql-block";
import { RowsTable } from "./rows-table";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, formatElapsed } from "@/lib/utils";
import { pivotSourceRows } from "@/lib/turn-to-block";
import type { ResultRows } from "@/lib/result-rows";
import type {
  ColumnCandidateT,
  DatasetCandidateT,
  DerivationT,
  SourceCandidateT,
} from "@/lib/types";

export type RailCard =
  | {
      id: string;
      kind: "retrieval_started";
      query: string;
      k: number;
    }
  | {
      id: string;
      kind: "datasets_ranked";
      candidates: DatasetCandidateT[];
    }
  | {
      id: string;
      kind: "columns_ranked";
      packageIds: string[];
      candidates: ColumnCandidateT[];
    }
  | {
      id: string;
      kind: "sample_rows";
      packageId: string;
      rows: Record<string, unknown>[];
    }
  | {
      id: string;
      kind: "sql_generated";
      sql: string;
      rationale: string;
      guard?: {
        accepted: boolean;
        reason: string | null;
        sql_final: string;
      };
      // `ResultRows` rather than a bare array: the rows are assembled
      // from two frames, and the card has to carry which call owns them.
      executed?: ResultRows & {
        row_count: number;
        elapsed_ms: number | null;
      };
    }
  | {
      id: string;
      kind: "tool_error";
      tool: string;
      message: string;
    }
  | {
      id: string;
      kind: "budget_exceeded";
      which: "tool_calls" | "sql_executions" | "dollars";
      value: number;
      cap: number;
    }
  | {
      id: string;
      kind: "turn_timeout";
      elapsed_ms: number;
      cap_ms: number;
    }
  | {
      id: string;
      kind: "derivation";
      derivation: DerivationT;
    }
  | {
      id: string;
      kind: "calculation";
      items: { label: string; expression: string; value: number | null }[];
    }
  | {
      id: string;
      kind: "source_search";
      source: string;
      query: string;
      candidates: SourceCandidateT[];
    }
  | {
      id: string;
      kind: "source_data";
      source: string;
      tableId: string;
      title: string;
      url: string;
      request: Record<string, unknown>;
      rowCount: number;
      rows: Record<string, unknown>[];
      /** The matching `tool_result` coverage (period, last update,
       * partial), attached when it arrives. Read by notebook charts. */
      coverage?: Record<string, unknown> | null;
    };

export interface EvidenceRailProps {
  cards: RailCard[];
  isStreaming?: boolean;
  cached?: boolean;
  className?: string;
}

export function EvidenceRail({
  cards,
  isStreaming,
  cached,
  className,
}: EvidenceRailProps) {
  return (
    <div className={cn("flex h-full flex-col", className)}>
      <div className="border-b border-ink px-5 py-4">
        <p className="label-caps text-[10px] text-muted">Trace</p>
        <h2 className="mt-1 font-serif text-xl font-medium text-ink">Evidence</h2>
        <p className="mt-0.5 text-xs text-muted">
          Every source, query and row behind the answer.
        </p>
      </div>
      <div className="flex-1 overflow-y-auto px-5 py-5">
        {cards.length === 0 && !isStreaming && (
          <EmptyRail />
        )}
        {cards.length === 0 && isStreaming && <SearchingSkeleton />}
        <ol className="space-y-3">
          {cards.map((card, i) => (
            <RailItem key={card.id} card={card} index={i + 1} />
          ))}
        </ol>
        {cached && cards.length > 0 && (
          <div className="mt-4 flex items-center gap-1.5 border border-dashed border-rule bg-white/50 px-3 py-2 text-[11px] text-muted">
            <CheckCircle2 className="h-3 w-3 text-teal" />
            Replayed from cache. Identical question, warm result.
          </div>
        )}
      </div>
    </div>
  );
}

function EmptyRail() {
  return (
    <div className="ledger border border-dashed border-rule bg-white/50 p-6 text-center">
      <Sparkles className="mx-auto mb-3 h-5 w-5 text-coral" />
      <p className="font-serif text-[17px] text-ink">
        Ask a question to see the evidence trace
      </p>
      <p className="mt-1 text-xs text-muted">
        Every government source read for the answer lands here.
      </p>
    </div>
  );
}

function SearchingSkeleton() {
  return (
    <ol className="space-y-3">
      {[0, 1].map((i) => (
        <li
          key={i}
          className="space-y-2 border border-hairline bg-white p-4"
        >
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-1/2" />
        </li>
      ))}
    </ol>
  );
}

function RailItem({ card, index }: { card: RailCard; index: number }) {
  switch (card.kind) {
    case "retrieval_started":
      return (
        <RailShell
          index={index}
          icon={<Database className="h-4 w-4" />}
          title="Searching datasets"
          meta={`k=${card.k}`}
        >
          <p className="text-xs text-body">
            Query: <span className="font-mono text-ink">{card.query}</span>
          </p>
        </RailShell>
      );

    case "datasets_ranked":
      return (
        <RailShell
          index={index}
          icon={<Database className="h-4 w-4" />}
          title="Candidate datasets"
          meta={`${card.candidates.length} ranked`}
        >
          <ol className="mt-2 space-y-2">
            {card.candidates.slice(0, 5).map((c, i) => (
              <DatasetCard key={c.package_id} index={i + 1} candidate={c} />
            ))}
          </ol>
        </RailShell>
      );

    case "columns_ranked":
      return (
        <RailShell
          index={index}
          icon={<Columns3 className="h-4 w-4" />}
          title="Candidate columns"
          meta={`${card.candidates.length} ranked`}
        >
          <div className="mt-2">
            <ColumnList candidates={card.candidates} />
          </div>
        </RailShell>
      );

    case "sample_rows":
      return (
        <RailShell
          index={index}
          icon={<Table className="h-4 w-4" />}
          title="Sample rows"
          meta={card.packageId}
        >
          <div className="mt-2">
            <RowsTable rows={card.rows} maxRows={5} compact />
          </div>
        </RailShell>
      );

    case "sql_generated": {
      const status = card.guard
        ? card.guard.accepted
          ? "accepted"
          : "rejected"
        : "pending";
      return (
        <RailShell
          index={index}
          icon={
            card.guard?.accepted === false ? (
              <ShieldAlert className="h-4 w-4 text-error" />
            ) : (
              <ShieldCheck className="h-4 w-4 text-navy" />
            )
          }
          title={card.guard ? "SQL + guardrails" : "SQL generated"}
        >
          <div className="mt-2 space-y-2">
            <SqlBlock
              sql={card.guard?.sql_final ?? card.sql}
              rationale={card.rationale}
              status={status}
              reason={card.guard?.reason ?? null}
            />
            {card.executed && (
              <RowsTable
                rows={card.executed.rows}
                caption={
                  <>
                    <span>
                      {card.executed.row_count.toLocaleString()} rows ·{" "}
                      {formatElapsed(card.executed.elapsed_ms)}
                    </span>
                  </>
                }
              />
            )}
          </div>
        </RailShell>
      );
    }

    case "tool_error":
      return (
        <RailShell
          index={index}
          icon={<AlertTriangle className="h-4 w-4 text-error" />}
          title="Tool error"
          meta={card.tool}
        >
          <p className="mt-1 text-xs text-error">{card.message}</p>
        </RailShell>
      );

    case "budget_exceeded":
      return (
        <RailShell
          index={index}
          icon={<AlertTriangle className="h-4 w-4 text-amber" />}
          title="Budget exceeded"
          meta={card.which.replace("_", " ")}
        >
          <p className="mt-1 text-xs text-body">
            Cap {card.cap} reached at value {card.value}. The model was asked to
            produce a best-effort answer with what it has.
          </p>
        </RailShell>
      );

    case "turn_timeout":
      return (
        <RailShell
          index={index}
          icon={<Clock className="h-4 w-4 text-error" />}
          title="Turn timeout"
          meta={formatElapsed(card.elapsed_ms)}
        >
          <p className="mt-1 text-xs text-body">
            Wall-clock cap {formatElapsed(card.cap_ms)} exceeded. Please
            re-ask.
          </p>
        </RailShell>
      );

    case "derivation":
      return <DerivationCard index={index} derivation={card.derivation} />;

    case "calculation":
      return (
        <RailShell
          index={index}
          icon={<Sigma className="h-4 w-4 text-body" />}
          title="Calculations"
          meta={`${card.items.length}`}
        >
          <ul className="space-y-1 font-mono text-[11px] text-body">
            {card.items.map((it) => (
              <li key={it.label} className="leading-snug">
                <span className="text-muted">{it.label.replace(/_/g, " ")}: </span>
                {it.expression} ={" "}
                <span className="font-semibold text-ink">
                  {it.value === null
                    ? "refused"
                    : it.value.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                </span>
              </li>
            ))}
          </ul>
        </RailShell>
      );

    case "source_search":
      return (
        <RailShell
          index={index}
          icon={<BarChart3 className="h-4 w-4" />}
          title={
            card.source === "statcan"
              ? "Statistics Canada tables"
              : "open.canada.ca catalogue"
          }
          meta={`${card.candidates.length} found`}
        >
          <p className="text-xs text-body">
            Query: <span className="font-mono text-ink">{card.query}</span>
          </p>
          <ol className="mt-2 space-y-1.5">
            {card.candidates.slice(0, 5).map((c) => (
              <li key={c.url} className="text-xs leading-snug">
                <a
                  href={c.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-ink hover:text-navy hover:underline"
                >
                  {c.title}
                </a>
                <span className="ml-1 tabular-nums text-[10px] text-muted">
                  {[c.table_id, c.frequency, c.end ? `to ${c.end}` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </li>
            ))}
          </ol>
        </RailShell>
      );

    case "source_data": {
      const statcan = card.source === "statcan";
      const req = card.request as {
        start_period?: string | null;
        end_period?: string | null;
      };
      const window = statcan
        ? req.start_period || req.end_period
          ? `${req.start_period ?? "…"} → ${req.end_period ?? "latest"}`
          : "latest periods"
        : describeLiveQuery(card.request);
      return (
        <RailShell
          index={index}
          icon={<BarChart3 className="h-4 w-4 text-teal" />}
          title={SOURCE_LABELS[card.source] ?? `${card.source} data`}
          meta={`${card.rowCount.toLocaleString()} ${statcan ? "values" : "rows"}`}
        >
          <a
            href={card.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex items-start gap-1 text-xs font-medium leading-snug text-ink hover:text-navy"
          >
            <span className="group-hover:underline">{card.title}</span>
            <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-muted" />
          </a>
          <p className="mt-0.5 text-[11px] leading-snug text-muted">
            {sourceLine(card, window)}
          </p>
          <div className="mt-2">
            <RowsTable
              rows={statcan ? pivotSourceRows(card.rows) : card.rows}
              maxRows={500}
              compact
            />
          </div>
        </RailShell>
      );
    }

    default:
      // exhaustiveness for TS
      return null;
  }
}

const SOURCE_LABELS: Record<string, string> = {
  statcan: "Statistics Canada data",
  "open.canada.ca": "open.canada.ca data",
  facts: "Federal spending (nightly copy)",
  parliament: "Parliament record",
  curated: "Linked public record",
  web: "Government web search",
  gov_document: "Government document",
};

/**
 * Where a source card's rows came from, in words. Live reads say "read
 * live"; MapleQuery's own mirrors say they are copies and, when the
 * tool reported it, the publisher's as-of date.
 */
function sourceLine(
  card: { source: string; tableId?: string; request: Record<string, unknown> },
  window: string,
): string {
  switch (card.source) {
    case "statcan":
      return `Table ${card.tableId} · ${window} · read live from StatCan`;
    case "parliament":
      return `${describeLiveQuery(card.request)} · read live from openparliament.ca`;
    case "facts": {
      const cov = card.request.coverage as { as_of?: string } | null | undefined;
      const asOf = cov?.as_of ? `, updated ${cov.as_of}` : "";
      return `From MapleQuery's nightly copy of open.canada.ca${asOf}`;
    }
    case "curated":
      return card.tableId === "politician_records"
        ? "From MapleQuery's weekly copy of government records for this leader"
        : `${describeLiveQuery(card.request)} · Elections Canada and House of Commons records, linked to this person`;
    case "web":
      return "Government websites only (allowlisted domains)";
    case "gov_document":
      return "Fetched live from a government site";
    default:
      return `${window} · read live from open.canada.ca`;
  }
}

/** One line for what a live query asked for. */
function describeLiveQuery(request: Record<string, unknown>): string {
  const parts: string[] = [];
  const fmt = (v: unknown) =>
    Object.entries((v ?? {}) as Record<string, unknown>)
      .map(([k, x]) => `${k}=${Array.isArray(x) ? x.join("|") : String(x)}`)
      .join(", ");
  if (request.filters) parts.push(`filters ${fmt(request.filters)}`);
  if (request.text) parts.push(`matching ${fmt(request.text)}`);
  if (Array.isArray(request.group_by) && request.group_by.length)
    parts.push(`by ${request.group_by.join(", ")}`);
  if (request.dedupe) parts.push("latest amendments only");
  for (const key of ["politician", "bill", "query", "since", "session"]) {
    const v = request[key];
    if (typeof v === "string" && v) parts.push(`${key} ${v}`);
  }
  return parts.join(" · ") || "rows";
}

const FLAG_LABELS: Record<string, string> = {
  cross_source_sum: "summed across multiple datasets",
  unknown_units: "units unverified",
  ungrounded: "figure not tied to a computed total",
  unverified: "not computed by a query — treat with caution",
};

function formatDerivedValue(d: DerivationT): string {
  if (d.result_value === null) return "computed figure";
  const scaleNote =
    d.unit_scale === "unknown"
      ? " (units unverified)"
      : d.unit_scale !== "dollars" && d.unit_scale !== "count"
        ? ` (column reported in ${d.unit_scale})`
        : "";
  const abs = Math.abs(d.result_value);
  const magnitude =
    abs >= 1e9
      ? `${(d.result_value / 1e9).toFixed(1)}B`
      : abs >= 1e6
        ? `${(d.result_value / 1e6).toFixed(1)}M`
        : abs >= 1e3
          ? `${(d.result_value / 1e3).toFixed(1)}K`
          : `${d.result_value}`;
  const prefix = d.unit_scale === "count" ? "" : "$";
  return `${prefix}${magnitude}${scaleNote}`;
}

function DerivationCard({
  index,
  derivation: d,
}: {
  index: number;
  derivation: DerivationT;
}) {
  const computed = d.aggregation !== "none";
  const unverified = d.flags.includes("unverified");
  const how = `${d.aggregation}${
    d.value_columns.length ? ` of ${d.value_columns.join(", ")}` : ""
  }`;
  return (
    <RailShell
      index={index}
      icon={<Sigma className="h-4 w-4 text-body" />}
      title={unverified ? "Unverified figure" : "How I got this number"}
      meta={formatDerivedValue(d)}
    >
      <dl className="mt-1 space-y-1 text-xs text-body">
        {d.dataset_titles.length > 0 && (
          <div>
            <dt className="inline font-medium text-muted">From: </dt>
            <dd className="inline">{d.dataset_titles.join(", ")}</dd>
          </div>
        )}
        {computed && (
          <div>
            <dt className="inline font-medium text-muted">How: </dt>
            <dd className="inline">{how}</dd>
          </div>
        )}
        {computed && d.source_row_estimate > 0 && (
          <div>
            <dt className="inline font-medium text-muted">Over: </dt>
            <dd className="inline">
              ~{d.source_row_estimate.toLocaleString()} rows
            </dd>
          </div>
        )}
        {!computed && (
          <p className="text-muted">
            I could not tie this figure to a query I ran.
          </p>
        )}
      </dl>
      {d.flags.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-1">
          {d.flags.map((flag) => (
            <li
              key={flag}
              className="border border-amber/50 bg-amber/10 px-1.5 py-0.5 text-[10px] font-medium text-gold-text"
            >
              {FLAG_LABELS[flag] ?? flag}
            </li>
          ))}
        </ul>
      )}
    </RailShell>
  );
}

function RailShell({
  index,
  icon,
  title,
  meta,
  children,
}: {
  index: number;
  icon: React.ReactNode;
  title: string;
  meta?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <li className="animate-rise border border-hairline bg-white p-4">
      <div className="flex items-center gap-2.5">
        <span className="grid h-6 w-6 shrink-0 place-items-center border border-hairline text-navy [&_svg]:h-3.5 [&_svg]:w-3.5">
          {icon}
        </span>
        <p className="text-sm font-medium text-ink">{title}</p>
        <span className="ml-auto shrink-0 font-mono text-[10px] uppercase tracking-wider text-coral">
          {String(index).padStart(2, "0")}
          {meta ? ` · ${meta}` : ""}
        </span>
      </div>
      {children && <div className="mt-2">{children}</div>}
    </li>
  );
}

// Wrap the icon-container in a coloured background based on the card kind
// via wrapper elements above; RailShell can be extended later if we want
// per-kind color chips.
export function railShellExports() {
  return { FileCode };
}
