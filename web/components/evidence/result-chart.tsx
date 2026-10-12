"use client";

import * as React from "react";
import { BarChart3, LineChart } from "lucide-react";
import {
  COUNT_COLUMN,
  categoryOptions,
  chartData,
  chartRenderOptions,
  renderChartSvg,
  resolveChartSpec,
  valueOptions,
  type Aggregate,
  type ChartOverrides,
  type ChartType,
} from "@/lib/chart";
import { profileFields } from "@/lib/fields";

export interface ResultChartProps {
  rows: Record<string, unknown>[];
  overrides?: ChartOverrides;
  onChange: (next: ChartOverrides) => void;
}

/**
 * A chart of a result set, plus the controls to re-aim it.
 *
 * It draws itself without being asked: `resolveChartSpec` infers a form
 * from the rows, so inserting a chart is one click rather than a
 * configuration exercise. The controls only ever write *overrides*,
 * never a full spec, so rows that changed under it fall back to the new
 * inference instead of pointing at a column that no longer exists.
 *
 * Takes plain rows and knows nothing about notebooks, so chat and
 * explorer can mount it as-is.
 */
export function ResultChart({ rows, overrides, onChange }: ResultChartProps) {
  const spec = React.useMemo(
    () => resolveChartSpec(rows, overrides),
    [rows, overrides],
  );
  const fields = React.useMemo(() => profileFields(rows), [rows]);
  const groupings = React.useMemo(() => categoryOptions(rows, fields), [rows, fields]);
  const data = React.useMemo(() => (spec ? chartData(rows, spec) : null), [rows, spec]);
  // Whether the current grouping adds rows together. When every group
  // is one row, "total" and "average" are the same number: offer the
  // value as given.
  const combined = !!data && data.rows > data.points.length + data.omitted;
  const measures = React.useMemo(() => {
    // Each number can be totalled or averaged; counting needs no column.
    const out: { value: string; label: string }[] = [];
    for (const m of valueOptions(fields)) {
      if (m.column === COUNT_COLUMN) {
        out.push({ value: `count|${COUNT_COLUMN}`, label: m.label });
        continue;
      }
      const summed = /^total\b/i.test(m.label);
      if (!combined || summed) {
        out.push({ value: `sum|${m.column}`, label: m.label });
        continue;
      }
      out.push({ value: `sum|${m.column}`, label: `Total ${m.label.toLowerCase()}` });
      out.push({ value: `avg|${m.column}`, label: `Average ${m.label.toLowerCase()}` });
    }
    return out;
  }, [fields, combined]);

  const svg = React.useMemo(
    () => (spec && data ? renderChartSvg(data, spec, chartRenderOptions(data, spec)) : ""),
    [data, spec],
  );

  if (!spec || !svg) {
    return (
      <div className="rounded-xl border border-dashed border-hairline bg-surface-soft/40 px-4 py-6 text-sm text-muted">
        Nothing here to chart: it needs at least two groups (years,
        departments, recipients) to compare.
      </div>
    );
  }

  const setType = (type: ChartType) => onChange({ ...overrides, type });

  return (
    <figure className="rounded-xl border border-hairline bg-white p-4">
      <figcaption className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex rounded-md border border-hairline p-0.5">
          <TypeButton
            active={spec.type === "bar"}
            onClick={() => setType("bar")}
            label="Bar"
            icon={<BarChart3 className="h-3.5 w-3.5" />}
          />
          <TypeButton
            active={spec.type === "line"}
            onClick={() => setType("line")}
            label="Line"
            icon={<LineChart className="h-3.5 w-3.5" />}
          />
        </div>
        <label className="inline-flex items-center gap-1 text-xs text-muted">
          Show
          <select
            value={`${
              spec.valueColumn === COUNT_COLUMN ? "count" : combined ? spec.aggregate : "sum"
            }|${spec.valueColumn}`}
            onChange={(e) => {
              const [aggregate, valueColumn] = e.target.value.split("|");
              onChange({ ...overrides, valueColumn, aggregate: aggregate as Aggregate });
            }}
            className={SELECT}
          >
            {measures.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-1 text-xs text-muted">
          by
          <select
            value={spec.categoryColumn}
            onChange={(e) => onChange({ ...overrides, categoryColumn: e.target.value })}
            className={SELECT}
          >
            {/* The current choice stays listed even when it is one the
                picker would not suggest. */}
            {!groupings.some((g) => g.key === spec.categoryColumn) && (
              <option value={spec.categoryColumn}>{spec.categoryColumn}</option>
            )}
            {groupings.filter((g) => g.suggested).map((g) => (
              <option key={g.key} value={g.key}>
                {g.label}
              </option>
            ))}
            {groupings.some((g) => !g.suggested) && (
              <optgroup label="Other columns">
                {groupings.filter((g) => !g.suggested).map((g) => (
                  <option key={g.key} value={g.key}>
                    {g.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
      </figcaption>
      {/* The markup is built by our own renderer, which XML-escapes every
          value that comes from the result set; nothing here is raw data. */}
      <div
        className="[&>svg]:h-auto [&>svg]:w-full"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </figure>
  );
}

function TypeButton({
  active,
  onClick,
  label,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy ${
        active
          ? "bg-surface-soft font-medium text-ink"
          : "text-muted hover:text-ink"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

const SELECT =
  "max-w-[240px] truncate rounded-md border border-hairline bg-white px-1.5 py-1 text-xs text-ink focus:border-navy focus:outline-none";
