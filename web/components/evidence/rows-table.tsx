"use client";

import * as React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  cellText,
  englishPart,
  formatNumber,
  isNoiseField,
  latestAmendments,
  profileFields,
  temporalKey,
  toNumber,
  type FieldProfile,
} from "@/lib/fields";

export interface RowsTableProps {
  rows: Record<string, unknown>[];
  emptyMessage?: string;
  maxRows?: number;
  className?: string;
  caption?: React.ReactNode;
  /** A totals row under the money columns, for tables worth adding up. */
  totals?: boolean;
  /** Narrow placements (the evidence rail): large figures read as
   * "$152.5B" with the exact value on hover, so a column fits. */
  compact?: boolean;
}

type Sort = { column: string; desc: boolean } | null;

const LONG_TEXT = 80;

function compactNumber(n: number, money: boolean): string {
  const s = Math.abs(n).toLocaleString("en-CA", {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  return `${n < 0 ? "-" : ""}${money ? "$" : ""}${s}`;
}

function formatCell(v: unknown, f: FieldProfile, compact = false): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (f.kind === "measure") {
    const n = toNumber(v);
    if (n !== null) {
      // Exact figures stay exact below a million; past that, a narrow
      // column gets the compact form and the hover keeps the full one.
      if (compact && Math.abs(n) >= 1_000_000) return compactNumber(n, f.money);
      return formatNumber(n, f.money);
    }
  }
  // Bilingual names ("Global Affairs Canada | Affaires mondiales
  // Canada") read in English; the full cell stays in the tooltip.
  return f.kind === "category" ? englishPart(cellText(v)) : cellText(v);
}

function compare(a: unknown, b: unknown, f: FieldProfile): number {
  const as = cellText(a);
  const bs = cellText(b);
  // Blanks sink, whichever way the column is sorted.
  if (!as || !bs) return as ? -1 : bs ? 1 : 0;
  if (f.kind === "measure") return (toNumber(as) ?? 0) - (toNumber(bs) ?? 0);
  if (f.kind === "time") return (temporalKey(as) ?? 0) - (temporalKey(bs) ?? 0);
  return as.localeCompare(bs, "en-CA", { numeric: true });
}

/**
 * A result set as something a person can read: columns named in plain
 * words, dollars formatted as dollars, numbers aligned, any column
 * sortable, and the columns nobody reads (row ids, amendment counters,
 * French twins) tucked behind one toggle rather than deleted.
 */
export function RowsTable({
  rows,
  emptyMessage = "No rows returned.",
  maxRows = 100,
  className,
  caption,
  totals = false,
  compact = false,
}: RowsTableProps) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const [moreRight, setMoreRight] = React.useState(false);
  // Show a fade + hint on the right edge while columns are hidden past
  // it, so a clipped table reads as scrollable rather than cut off.
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const check = () =>
      setMoreRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
    const ro = new ResizeObserver(check);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener("scroll", check, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", check);
    };
  }, []);
  const fields = React.useMemo(() => profileFields(rows), [rows]);
  const [showAll, setShowAll] = React.useState(false);
  const [sort, setSort] = React.useState<Sort>(null);

  const hidden = React.useMemo(
    () => fields.filter((f) => isNoiseField(f, fields)),
    [fields],
  );
  const columns = showAll ? fields : fields.filter((f) => !hidden.includes(f));

  const sorted = React.useMemo(() => {
    if (!sort) return rows;
    const f = fields.find((x) => x.name === sort.column);
    if (!f) return rows;
    const out = [...rows].sort((a, b) => compare(a[f.name], b[f.name], f));
    return sort.desc ? out.reverse() : out;
  }, [rows, fields, sort]);

  if (rows.length === 0) {
    return (
      <div
        className={cn(
          "border border-dashed border-rule bg-white/60 px-4 py-8 text-center text-sm text-muted",
          className,
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  const visible = sorted.slice(0, maxRows);
  // Grants and contracts repeat an agreement once per amendment, each
  // with its full value: the total counts each agreement once.
  const counted = totals ? latestAmendments(rows) : { rows, collapsed: 0 };
  const sums = totals
    ? columns.map((f) =>
        f.kind === "measure" && f.money
          ? counted.rows.reduce((n, r) => n + (toNumber(r[f.name]) ?? 0), 0)
          : null,
      )
    : [];
  const showTotals = rows.length > 1 && sums.some((s) => s !== null);

  const toggleSort = (column: string) =>
    setSort((cur) =>
      cur?.column !== column
        ? { column, desc: true }
        : cur.desc
          ? { column, desc: false }
          : null,
    );

  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border border-hairline bg-white",
        className,
      )}
    >
      {caption && (
        <div className="flex items-center justify-between border-b border-hairline bg-white px-4 py-2 font-mono text-[11px] text-muted">
          {caption}
        </div>
      )}
      <div className="relative">
      {moreRight && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 z-[2] flex w-10 items-start justify-end bg-gradient-to-l from-white via-white/80 to-transparent pr-1.5 pt-2 font-mono text-[11px] text-muted"
        >
          →
        </div>
      )}
      <div ref={scrollRef} className="max-h-[420px] overflow-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="sticky top-0 z-[1] bg-surface-soft shadow-[inset_0_-1px_0_var(--rule)]">
            <tr>
              {columns.map((f) => {
                const active = sort?.column === f.name;
                return (
                  <th
                    key={f.name}
                    title={f.name}
                    aria-sort={active ? (sort?.desc ? "descending" : "ascending") : undefined}
                    className={cn(
                      "px-3 py-2 text-[11px] font-medium tracking-wide text-muted",
                      f.kind === "measure" && "text-right",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(f.name)}
                      className={cn(
                        "inline-flex items-center gap-1 whitespace-nowrap hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy",
                        active && "text-ink",
                      )}
                    >
                      {f.label}
                      {active &&
                        (sort?.desc ? (
                          <ArrowDown className="h-3 w-3" />
                        ) : (
                          <ArrowUp className="h-3 w-3" />
                        ))}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="text-[13px] text-ink">
            {visible.map((row, i) => (
              <tr
                key={i}
                className="border-b border-hairline last:border-0 hover:bg-red-tint/40"
              >
                {columns.map((f) => {
                  const text = formatCell(row[f.name], f, compact);
                  const full = cellText(row[f.name]);
                  const long = text.length > LONG_TEXT;
                  return (
                    <td
                      key={f.name}
                      title={long || full !== text ? full : undefined}
                      className={cn(
                        "px-3 py-2 align-top",
                        f.kind === "measure"
                          ? "whitespace-nowrap text-right font-mono tabular-nums"
                          : f.kind === "id" || f.kind === "time"
                            ? "whitespace-nowrap font-mono text-[12px] text-muted"
                            : "min-w-[140px] max-w-[360px]",
                      )}
                    >
                      {long ? `${text.slice(0, LONG_TEXT).trimEnd()}…` : text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {showTotals && (
            <tfoot className="sticky bottom-0 bg-white text-[13px] font-semibold text-ink shadow-[inset_0_1px_0_var(--ink)]">
              <tr>
                {columns.map((f, i) => (
                  <td
                    key={f.name}
                    className={cn(
                      "border-t border-hairline px-3 py-2",
                      sums[i] !== null && "text-right font-mono tabular-nums",
                    )}
                  >
                    {sums[i] !== null
                      ? compact && Math.abs(sums[i] as number) >= 1_000_000
                        ? compactNumber(sums[i] as number, true)
                        : formatNumber(sums[i] as number, true)
                      : i === 0
                        ? counted.collapsed
                          ? `Total (${counted.rows.length} agreements, latest amendment each)`
                          : `Total (${rows.length} rows)`
                        : ""}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      </div>
      {moreRight && (
        <div className="flex items-center justify-end gap-1.5 border-t border-hairline bg-surface-soft/60 px-3 py-1.5 font-mono text-[10.5px] text-muted">
          Scroll sideways for more columns <span aria-hidden="true">→</span>
        </div>
      )}
      {(rows.length > visible.length || hidden.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline bg-surface-soft/60 px-4 py-2 text-[11px] text-muted">
          <span>
            {rows.length > visible.length
              ? `Showing ${visible.length} of ${rows.length} rows${showTotals ? "; total covers all" : ""}.`
              : ""}
          </span>
          {hidden.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className="underline-offset-2 hover:text-ink hover:underline"
            >
              {showAll
                ? "Hide extra columns"
                : `Show ${hidden.length} more column${hidden.length === 1 ? "" : "s"}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
