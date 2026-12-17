/**
 * Which charts an answer brings into a notebook, and what each shows.
 *
 * An auto chart is worth drawing only if it answers the question. The
 * plan, in order of preference:
 *
 * 1. **The answer's own table.** When the answer prints a table, that
 *    is its statement of which rows and which measure matter. The table
 *    is matched against the tool results; the chart then draws the
 *    *tool's* numbers for the rows and measure the table shows. A table
 *    that matches no tool result (figures quoted from web pages) is not
 *    charted: a chart only draws numbers a tool returned.
 * 2. **A tool result that stands on its own**: a time series, or a
 *    ranking that the tool actually ranked by the number drawn (or that
 *    holds every group). The first five of 77 rows sorted by name are
 *    not a top five, so they are never drawn as one.
 * 3. **Nothing.** No chart is better than a chart that answers nothing.
 *
 * Never drawn automatically: counts of records ("Number of records by
 * year") unless the question asks how many; anything with fewer than
 * three groups. At most three charts, most relevant first.
 */

import { parseCellNumber, parseMarkdownTables, tableColumns, type AnswerTable } from "./answer-tables";
import {
  COUNT_COLUMN,
  buildChartModel,
  categoryOptions,
  columnLabel,
  columnUnit,
  inferChartSpec,
  resolveChartSpec,
  scaledNumber,
  type ChartOverrides,
  type ChartSpec,
} from "./chart";
import type { ResultDataset } from "./datasets";
import { cellText, cellValue, englishPart, profileFields } from "./fields";
import { chartContext } from "./notebook";

export const MAX_AUTO_CHARTS = 3;

export interface PlannedChart {
  datasetId: string;
  overrides?: ChartOverrides;
  /** Why it was chosen, for tests and debugging. */
  reason: "answer-table" | "time-series" | "ranking" | "complete";
}

const TOTAL_COLUMN = /^(value|total|amount|amount_cad|total_value|total_amount)$/i;
const ASKS_COUNT = /\b(how many|number of|count of|counts?)\b/i;

/** "Royal Canadian Mounted Police | Gendarmerie…" and "royal canadian
 * mounted police" compare equal; "2024–25" equals "2024-25". */
function norm(s: string): string {
  return englishPart(s)
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9-]+/g, " ")
    .trim();
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.5, Math.abs(b) * 0.02);
}

interface TableMatch {
  dataset: ResultDataset;
  categoryColumn: string;
  valueColumn: string;
  /** Category keys (as the chart groups them) the table lists. */
  keys: string[];
  /** Groups in the dataset under that category. */
  groups: number;
}

/** The tool result an answer table was read from, if any. */
export function matchAnswerTable(table: AnswerTable, datasets: ResultDataset[]): TableMatch | null {
  const cols = tableColumns(table);
  const labelIdx = cols.findIndex((c) => !c.numeric);
  if (labelIdx < 0 || table.rows.length < 2) return null;
  const numeric = cols.map((c, i) => ({ c, i })).filter(({ c }) => c.numeric && !c.ordinal);
  if (numeric.length === 0) return null;
  // The column the table is ordered by, largest first, is its point.
  const sortedDesc = numeric.find(({ i }) => {
    const vs = table.rows.map((r) => parseCellNumber(r[i] ?? "").value);
    return vs.every((v, k) => k === 0 || v === null || vs[k - 1] === null || (vs[k - 1] as number) >= v);
  });
  const order = sortedDesc ? [sortedDesc, ...numeric.filter((n) => n !== sortedDesc)] : numeric;

  // Latest results first: the model fetches what it answers from last.
  for (const d of [...datasets].reverse()) {
    const ctx = chartContext(d);
    const fields = profileFields(d.rows);
    const categories = fields.filter((f) => f.kind === "category" || f.kind === "time" || f.kind === "text");
    const measures = fields.filter((f) => f.kind === "measure");
    for (const cat of categories) {
      const byKey = new Map<string, Record<string, unknown>[]>();
      for (const r of d.rows) {
        const k = norm(cellText(cellValue(r, cat.name)));
        if (k) byKey.set(k, [...(byKey.get(k) ?? []), r]);
      }
      const hits = table.rows
        .map((row) => ({ row, rows: byKey.get(norm(row[labelIdx] ?? "")) }))
        .filter((h): h is { row: string[]; rows: Record<string, unknown>[] } => !!h.rows && h.rows.length === 1);
      if (hits.length < Math.max(2, Math.ceil(table.rows.length * 0.6))) continue;
      for (const { i } of order) {
        for (const m of measures) {
          const col = cols[i];
          const agrees = hits.every(({ row, rows }) => {
            const p = parseCellNumber(row[i] ?? "");
            const t = p.value === null || p.scaled ? p.value : p.value * col.scale;
            const v = scaledNumber(rows[0], m.name, ctx);
            return t === null || v === null ? t === v : close(t, v);
          });
          if (!agrees) continue;
          return {
            dataset: d,
            categoryColumn: cat.name,
            valueColumn: m.name,
            keys: hits.map(({ rows }) => englishPart(cellText(cellValue(rows[0], cat.name)))),
            groups: byKey.size,
          };
        }
      }
    }
  }
  return null;
}

function cited(d: ResultDataset, text: string): boolean {
  const body = text.toLowerCase();
  if (d.url && body.includes(d.url.replace(/^https?:\/\//, "").toLowerCase())) return true;
  if (d.source === "statcan" && d.tableId) {
    const id = d.tableId.replace(/-/g, "");
    return body.includes(d.tableId.toLowerCase()) || body.includes(`pid=${id.slice(0, 8)}`);
  }
  return false;
}

function words(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3),
  );
}

/** A tool result's own chart, or null when it would not answer anything. */
function standaloneChart(
  d: ResultDataset,
  question: string,
): { overrides?: ChartOverrides; reason: PlannedChart["reason"]; valueLabel: string } | null {
  const ctx = chartContext(d);
  const fields = profileFields(d.rows);
  let spec = inferChartSpec(d.rows, ctx);
  if (!spec && d.rankedBy) {
    // Too many names to chart them all (77 departments), but the tool
    // ranked them: the top of that ranking is a chart.
    const category = categoryOptions(d.rows, fields, ctx).find((o) => fields.some((f) => f.name === o.key && f.kind === "category"));
    if (category && fields.some((f) => f.name === d.rankedBy && f.kind === "measure")) {
      spec = resolveChartSpec(d.rows, { categoryColumn: category.key, valueColumn: d.rankedBy, type: "bar" }, ctx);
      if (spec) return finish(d, spec, { categoryColumn: category.key, valueColumn: d.rankedBy, type: "bar" }, "ranking", question);
    }
  }
  if (!spec) return null;
  const isMeasure = (c: string) => fields.some((f) => f.name === c && f.kind === "measure");
  const countOnly = spec.valueColumn === COUNT_COLUMN || columnUnit(spec.valueColumn, ctx) === "count";
  let overrides: ChartOverrides | undefined;
  let valueColumn = spec.valueColumn;
  const model = buildChartModel(d.rows, spec, undefined, ctx);
  if (model.totalGroups < 3) return null;
  let reason: PlannedChart["reason"];
  if (model.temporal) {
    reason = "time-series";
  } else {
    const rankedByDrawn =
      d.rankedBy === spec.valueColumn || (spec.type === "stacked" && !!d.rankedBy && TOTAL_COLUMN.test(d.rankedBy));
    if (rankedByDrawn) reason = "ranking";
    else if (d.allGroups) reason = "complete";
    else if (d.rankedBy && isMeasure(d.rankedBy) && columnUnit(d.rankedBy, ctx) !== "count") {
      // Ranked by another number: draw that one, the ranking is real.
      overrides = { valueColumn: d.rankedBy, type: "bar" };
      valueColumn = d.rankedBy;
      reason = "ranking";
    } else {
      return null;
    }
  }
  if ((countOnly && valueColumn === spec.valueColumn) && !ASKS_COUNT.test(question)) return null;
  return { overrides, reason, valueLabel: columnLabel(valueColumn, ctx) };
}

function finish(
  d: ResultDataset,
  spec: ChartSpec,
  overrides: ChartOverrides,
  reason: PlannedChart["reason"],
  question: string,
): { overrides?: ChartOverrides; reason: PlannedChart["reason"]; valueLabel: string } | null {
  const ctx = chartContext(d);
  if (columnUnit(spec.valueColumn, ctx) === "count" && !ASKS_COUNT.test(question)) return null;
  if (buildChartModel(d.rows, spec, overrides, ctx).totalGroups < 3) return null;
  return { overrides, reason, valueLabel: columnLabel(spec.valueColumn, ctx) };
}

/**
 * The charts to add for one answer, best first, at most three.
 */
export function planCharts(input: {
  question: string;
  answerText: string;
  datasets: ResultDataset[];
}): PlannedChart[] {
  const { question, answerText, datasets } = input;
  const out: (PlannedChart & { score: number; key: string })[] = [];
  const used = new Set<string>();

  parseMarkdownTables(answerText).forEach((t, ti) => {
    const m = matchAnswerTable(t, datasets);
    if (!m || m.keys.length < 3) return;
    const ctx = chartContext(m.dataset);
    const spec = inferChartSpec(m.dataset.rows, ctx);
    const overrides: ChartOverrides = {};
    // A stacked chart whose parts add up to the table's total already
    // draws that total; keep it, with its breakdown.
    const keepStack =
      spec?.type === "stacked" && spec.categoryColumn === m.categoryColumn && TOTAL_COLUMN.test(m.valueColumn);
    if (!keepStack) {
      if (spec?.categoryColumn !== m.categoryColumn) overrides.categoryColumn = m.categoryColumn;
      if (spec?.valueColumn !== m.valueColumn || spec?.seriesColumns.length !== 1) {
        overrides.valueColumn = m.valueColumn;
        if (spec?.type === "stacked") overrides.type = "bar";
      }
    }
    if (m.keys.length < m.groups) overrides.include = m.keys;
    const key = `${m.dataset.id}|${m.categoryColumn}|${keepStack ? "*" : m.valueColumn}`;
    if (used.has(key)) return;
    used.add(key);
    used.add(m.dataset.id);
    out.push({
      datasetId: m.dataset.id,
      overrides: Object.keys(overrides).length > 0 ? overrides : undefined,
      reason: "answer-table",
      score: 1000 - ti,
      key,
    });
  });

  const anyCited = datasets.some((d) => cited(d, answerText));
  const q = words(question);
  datasets.forEach((d, i) => {
    if (used.has(d.id)) return;
    if (anyCited && !cited(d, answerText)) return;
    const c = standaloneChart(d, question);
    if (!c) return;
    const overlap = [...words(`${c.valueLabel} ${d.title} ${d.label}`)].filter((w) => q.has(w)).length;
    out.push({
      datasetId: d.id,
      overrides: c.overrides,
      reason: c.reason,
      score: 100 + overlap * 10 + i,
      key: d.id,
    });
  });

  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_AUTO_CHARTS)
    .map(({ datasetId, overrides, reason }) => ({ datasetId, ...(overrides ? { overrides } : {}), reason }));
}

/**
 * Overrides that make a hand-picked table draw at once: none when the
 * inference already charts it, otherwise the first grouping and the
 * number the tool ranked by (or the first number), top ten.
 */
export function defaultChartOverrides(d: ResultDataset): ChartOverrides | undefined {
  const ctx = chartContext(d);
  const inferred = inferChartSpec(d.rows, ctx);
  let out: ChartOverrides | undefined;
  let category = inferred?.categoryColumn;
  if (!inferred) {
    const fields = profileFields(d.rows);
    const options = categoryOptions(d.rows, fields, ctx);
    const pick =
      options.find((o) => fields.some((f) => f.name === o.key && (f.kind === "category" || f.kind === "time"))) ?? options[0];
    const measures = fields.filter((f) => f.kind === "measure").map((f) => f.name);
    const value = d.rankedBy && measures.includes(d.rankedBy) ? d.rankedBy : measures[0];
    if (!pick || !value) return undefined;
    category = pick.key;
    out = { categoryColumn: pick.key, valueColumn: value, type: "bar", topN: 10 };
  }
  // A table that prints its subtotals beside its parts ("Operating
  // expenses total") would rank the total against the parts. The totals
  // start out excluded; the editor's checklist brings them back.
  if (category && d.rows.every((r) => Object.prototype.hasOwnProperty.call(r, category))) {
    const keys = [...new Set(d.rows.map((r) => String(r[category] ?? "")))];
    const totals = keys.filter((k) => TOTAL_ROW.test(k));
    if (totals.length > 0 && keys.length - totals.length >= 2) out = { ...out, exclude: totals };
  }
  return out;
}

const TOTAL_ROW = /^(grand\s+)?total\b|\btotal$|\btotals?\s*\(|^all\s/i;
