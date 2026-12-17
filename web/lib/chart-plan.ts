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
 * three groups; rows that mix kinds of record (a salary beside travel
 * claims), which no sum can honestly combine; a raw level (the CPI
 * index) under a question about its rate of change. When the measure is
 * in doubt there is no auto chart: "Chart this table" and "Add chart"
 * stay one click away. At most three charts, most relevant first.
 *
 * A table of rates the answer worked out from a tool's rows (year-over-
 * year inflation from the index) is charted as printed once every rate
 * has been recomputed from those rows and agrees (`lib/answer-check.ts`).
 */

import { parseCellNumber, parseMarkdownTables, tableColumns, type AnswerTable } from "./answer-tables";
import { matchDerivedTable } from "./answer-check";
import {
  COUNT_COLUMN,
  buildChartModel,
  categoryOptions,
  columnLabel,
  columnUnit,
  filterRows,
  inferChartSpec,
  kindLabel,
  mixedKinds,
  resolveChartSpec,
  scaledNumber,
  type ChartOverrides,
  type ChartSpec,
} from "./chart";
import type { ResultDataset } from "./datasets";
import { cellText, cellValue, derivedKey, englishPart, profileFields, temporalKey } from "./fields";
import { chartContext } from "./notebook";

export const MAX_AUTO_CHARTS = 3;

export interface PlannedChart {
  datasetId: string;
  overrides?: ChartOverrides;
  /** Why it was chosen, for tests and debugging. */
  reason: "answer-table" | "time-series" | "ranking" | "complete";
  /** The answer table it charts, when it charts one (`answer:<n>`'s n):
   * "Chart this table" finds it instead of adding a second copy. */
  answerTable?: number;
}

const TOTAL_COLUMN = /^(value|total|amount|amount_cad|total_value|total_amount)$/i;
const ASKS_COUNT = /\b(how many|number of|count of|counts?)\b/i;
/** The question wants a rate or a change, not a level. */
const ASKS_RATE = /\b(year[- ]over[- ]year|yoy|y\/y|inflation rate|rate of inflation|growth rate|rate of (change|growth)|per ?cent(age)? change|% change|month[- ]over[- ]month)\b/i;

/**
 * The years a question names as its window: "since 2024", "from
 * January 2024", "2015 to 2024", "in 2025". Null when it names none.
 */
export function questionYears(question: string): { from?: number; to?: number } | null {
  const years = Array.from(question.matchAll(/\b(19\d{2}|20\d{2})(?:\s*[-–/]\s*\d{2,4})?\b/g)).map((m) => ({
    year: Number(m[1]),
    before: question.slice(Math.max(0, (m.index ?? 0) - 24), m.index).toLowerCase(),
  }));
  if (years.length === 0) return null;
  if (years.length >= 2) return { from: Math.min(...years.map((y) => y.year)), to: Math.max(...years.map((y) => y.year)) };
  const [y] = years;
  if (/\b(since|from|after|starting)\b[^.]*$/.test(y.before)) return { from: y.year };
  if (/\b(until|through|to|before|up to)\b[^.]*$/.test(y.before)) return { to: y.year };
  return { from: y.year, to: y.year };
}

/** Period overrides that trim a time chart to the window the question
 * names, or nothing when the rows already sit inside it. */
function periodOverrides(keys: string[], question: string): Pick<ChartOverrides, "periodFrom" | "periodTo"> {
  const w = questionYears(question);
  if (!w) return {};
  const yearOf = (k: string) => Number(/(\d{4})/.exec(k)?.[1] ?? NaN);
  const sorted = [...keys].filter((k) => temporalKey(k) !== null).sort((a, b) => (temporalKey(a) as number) - (temporalKey(b) as number));
  const inside = sorted.filter((k) => (w.from === undefined || yearOf(k) >= w.from) && (w.to === undefined || yearOf(k) <= w.to));
  // A window the rows do not reach is not a reason to draw nothing.
  if (inside.length < 2 || inside.length === sorted.length) return {};
  const out: Pick<ChartOverrides, "periodFrom" | "periodTo"> = {};
  if (inside[0] !== sorted[0]) out.periodFrom = inside[0];
  if (inside.at(-1) !== sorted.at(-1)) out.periodTo = inside.at(-1);
  return out;
}

/**
 * The one record type a question asks about, from a table that mixes
 * several: "travel" for "What travel expenses…", from salary, travel
 * and travel_annual_total rows. Every word of the type must be in the
 * question; the most specific such type wins, and a tie is no answer.
 */
export function kindForQuestion(rows: Record<string, unknown>[], question: string): { column: string; value: string } | null {
  const mixed = mixedKinds(rows);
  if (!mixed) return null;
  const q = new Set(question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem));
  const hits = mixed.values
    .map((v) => ({ value: v.value, words: kindLabel(v.value).toLowerCase().split(/\s+/).filter(Boolean) }))
    .filter((v) => v.words.length > 0 && v.words.every((w) => q.has(stem(w))));
  if (hits.length === 0) return null;
  // "travel" and "hospitality" both asked: no single kind, no sum.
  const distinct = hits.filter((h) => !hits.some((o) => o !== h && o.words.length > h.words.length && h.words.every((w) => o.words.includes(w))));
  if (distinct.length !== 1) return null;
  return { column: mixed.column, value: distinct[0].value };
}

function stem(w: string): string {
  return w.replace(/(ies)$/, "y").replace(/(es|s)$/, "");
}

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
  // Salary beside travel claims: any sum would mix them. Not drawn
  // without being asked; "Add chart" filters to one kind or says why not.
  if (mixedKinds(d.rows)) return null;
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
  // A level (an index, a total) under a question about its rate of
  // change answers a different question.
  if (ASKS_RATE.test(question) && columnUnit(valueColumn, ctx) !== "percent") return null;
  if (model.temporal) {
    const window = periodOverrides(model.categories.map((c) => c.key), question);
    if (window.periodFrom || window.periodTo) overrides = { ...overrides, ...window };
  }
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
    if (!m) {
      // Rates the answer worked out from a tool's rows, each one
      // re-derived here and found to agree: the table as printed is the
      // measure the question asked for.
      const derived = matchDerivedTable(t, datasets, chartContext);
      if (!derived || used.has(`answer:${ti}`)) return;
      used.add(`answer:${ti}`);
      used.add(derived.dataset.id);
      out.push({ datasetId: `answer:${ti}`, reason: "answer-table", answerTable: ti, score: 1000 - ti, key: `answer:${ti}` });
      return;
    }
    if (m.keys.length < 3) return;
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
      answerTable: ti,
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
    .map(({ datasetId, overrides, reason, answerTable }) => ({
      datasetId,
      ...(overrides ? { overrides } : {}),
      reason,
      ...(answerTable !== undefined ? { answerTable } : {}),
    }));
}

/**
 * Overrides that make a hand-picked table draw at once: none when the
 * inference already charts it, otherwise the first grouping and the
 * number the tool ranked by (or the first number), top ten.
 *
 * Given the question, it also reads what the question pins down: the
 * one record type it asks about (travel, out of salary and travel), a
 * grouping by quarter when it says "by quarter", and the years it names.
 * Rows of several kinds with no one kind asked for are left as they
 * are, and the chart then refuses to sum them (see `resolveChart`).
 */
export function defaultChartOverrides(d: ResultDataset, question = ""): ChartOverrides | undefined {
  const ctx = chartContext(d);
  const kind = question ? kindForQuestion(d.rows, question) : null;
  const where = kind ? { column: kind.column, values: [kind.value] } : undefined;
  const rows = filterRows(d.rows, where ? { where } : undefined);
  const inferred = inferChartSpec(rows, ctx);
  let out: ChartOverrides | undefined = where ? { where } : undefined;
  let category = inferred?.categoryColumn;
  if (!inferred) {
    const fields = profileFields(rows);
    const options = categoryOptions(rows, fields, ctx);
    const pick =
      options.find((o) => fields.some((f) => f.name === o.key && (f.kind === "category" || f.kind === "time"))) ?? options[0];
    const measures = fields.filter((f) => f.kind === "measure").map((f) => f.name);
    const value = d.rankedBy && measures.includes(d.rankedBy) ? d.rankedBy : measures[0];
    if (!pick || !value) return out;
    category = pick.key;
    out = { ...out, categoryColumn: pick.key, valueColumn: value, type: "bar", topN: 10 };
  }
  // "By quarter": the quarter of the date the time axis is built from.
  if (/\bquarter(s|ly)?\b/i.test(question) && category) {
    const base = /^(year|fiscal_year|month):(.+)$/.exec(category)?.[2];
    const dateColumn = base ?? profileFields(rows).find((f) => f.kind === "time" && f.fullDates)?.name;
    if (dateColumn && rows.some((r) => cellText(r[dateColumn]))) {
      category = derivedKey("quarter", dateColumn);
      out = { ...out, categoryColumn: category, type: "bar", orientation: "vertical", topN: undefined };
    }
  }
  // A table that prints its subtotals beside its parts ("Operating
  // expenses total") would rank the total against the parts. The totals
  // start out excluded; the editor's checklist brings them back.
  if (category && rows.every((r) => Object.prototype.hasOwnProperty.call(r, category))) {
    const keys = [...new Set(rows.map((r) => String(r[category] ?? "")))];
    const totals = keys.filter((k) => TOTAL_ROW.test(k));
    if (totals.length > 0 && keys.length - totals.length >= 2) out = { ...out, exclude: totals };
  }
  // The years the question names, on a time axis.
  if (category && question) {
    const keys = [...new Set(rows.map((r) => cellText(cellValue(r, category as string))).filter(Boolean))];
    if (keys.length > 0 && keys.every((k) => temporalKey(k) !== null)) {
      const window = periodOverrides(keys, question);
      if (window.periodFrom || window.periodTo) out = { ...out, ...window };
    }
  }
  return out;
}

const TOTAL_ROW = /^(grand\s+)?total\b|\btotal$|\btotals?\s*\(|^all\s/i;
