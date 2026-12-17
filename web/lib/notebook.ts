/**
 * Notebook-shape helpers: what a notebook exports, where a chart gets
 * its rows, and the one migration between block layouts.
 *
 * Kept apart from `storage.ts`, which is about persistence and knows
 * nothing about what a block means.
 */

import { humanSeriesTitle } from "./datasets";
import { answerTableDataset, parseMarkdownTables } from "./answer-tables";
import { columnMagnitude, fieldLabel } from "./fields";
import { citedSources } from "./turn-to-block";
import { answerTableEdited, CHART_FROM_ORIGINAL_NOTE } from "./answer-edit";
import type { Unit } from "./number-format";
import { uuid } from "./utils";
import type {
  StoredNotebook,
  StoredNotebookBlock,
  StoredNotebookBlockChart,
  StoredNotebookBlockQuery,
} from "./storage";
import {
  buildChartModel,
  defaultTitle,
  kindLabel,
  modelNotes,
  resolveChartSpec,
  type ChartContext,
  type ChartModel,
  type ChartSpec,
  type MixedKinds,
} from "./chart";
import { matchDerivedTable } from "./answer-check";
import { matchAnswerTable } from "./chart-plan";
import {
  coverageNote,
  datasetCitation,
  type ResultDataset,
} from "./datasets";

/** Blocks that make it into the exported document. */
export function exportableBlocks(
  nb: StoredNotebook,
): StoredNotebookBlock[] {
  return nb.blocks.filter((b) => !b.hidden);
}

export function hiddenBlockCount(nb: StoredNotebook): number {
  return nb.blocks.filter((b) => b.hidden).length;
}

/** Query blocks that have run and returned rows — what a chart can read. */
export function chartableSources(
  blocks: StoredNotebookBlock[],
): StoredNotebookBlockQuery[] {
  // `rows?.length`, not `rows.length`: these blocks come back out of
  // localStorage, whose shape is versioned by hand, and a result written
  // by an older build (or half-written by an interrupted run) must not
  // take the whole page down on read.
  return blocks.filter(
    (b): b is StoredNotebookBlockQuery =>
      b.type === "query" && (b.result?.rows?.length ?? 0) > 0,
  );
}

/**
 * The rows a chart block draws, or null when its source is gone or has
 * not run. Null is a state the chart block renders, not an error — a
 * dangling reference has to be visible to be repairable.
 */
export function chartSource(
  blocks: StoredNotebookBlock[],
  sourceBlockId: string,
): StoredNotebookBlockQuery | null {
  const source = blocks.find((b) => b.id === sourceBlockId);
  return source && source.type === "query" ? source : null;
}

/**
 * Convert the older inline chart — a `chart` field on a query block —
 * into a chart block sitting just after it.
 *
 * Charts began as a property of a query block, which made them the one
 * thing in a notebook that could not be moved, removed, or placed
 * against a different question. Promoting them to blocks costs this one
 * read-time conversion; it runs on load, is idempotent (it clears the
 * field it reads), and leaves a notebook that never had an inline chart
 * completely untouched, object identity included.
 */
export function migrateInlineCharts(nb: StoredNotebook): StoredNotebook {
  if (!nb.blocks.some((b) => b.type === "query" && b.chart)) return nb;

  const blocks: StoredNotebookBlock[] = [];
  for (const block of nb.blocks) {
    if (block.type !== "query" || !block.chart) {
      blocks.push(block);
      continue;
    }
    const { chart, ...rest } = block;
    blocks.push(rest);
    // The old shape's `hidden` meant "chart dismissed". A dismissed
    // chart becomes no chart block at all rather than a hidden one,
    // because hiding now means something else entirely.
    if (chart.hidden) continue;
    blocks.push({
      type: "chart",
      id: uuid(),
      sourceBlockId: block.id,
      ...(chart.type || chart.categoryColumn || chart.valueColumn
        ? {
            overrides: {
              ...(chart.type ? { type: chart.type } : {}),
              ...(chart.categoryColumn
                ? { categoryColumn: chart.categoryColumn }
                : {}),
              ...(chart.valueColumn
                ? { valueColumn: chart.valueColumn }
                : {}),
            },
          }
        : {}),
    });
  }
  return { ...nb, blocks };
}

// ---------------------------------------------------------------------------
// Charts: one resolution for the screen and every export
// ---------------------------------------------------------------------------

/** The dataset a chart block draws, or a stand-in built from the
 * source's primary rows for blocks that predate datasets. */
export function chartDataset(
  source: StoredNotebookBlockQuery | null,
  datasetId?: string,
): ResultDataset | null {
  const result = source?.result;
  if (!result) return null;
  const sets = result.datasets ?? [];
  const picked = datasetId ? sets.find((d) => d.id === datasetId) : undefined;
  if (picked) return picked;
  if (datasetId?.startsWith("answer:")) return answerDatasets(source).find((d) => d.id === datasetId) ?? null;
  if (!datasetId && sets.length > 0 && result.rows === sets[sets.length - 1]?.rows) {
    return sets[sets.length - 1];
  }
  if ((result.rows?.length ?? 0) === 0) return null;
  const s = result.sources?.[0];
  return {
    id: "rows",
    source: s?.source ?? (result.sql ? "sql" : "statcan"),
    tableId: s?.tableId,
    title: s?.title ?? "Query result",
    label: "",
    url: s?.url,
    rows: result.rows,
  };
}

export function chartContext(d: ResultDataset | null): ChartContext | undefined {
  if (!d) return undefined;
  // StatCan names are recomputed rather than read back, so notebooks
  // saved before human titles existed get them too.
  const labels =
    d.source === "statcan" && d.labels?.value && !/^\d+ series$/.test(d.label)
      ? { ...d.labels, value: humanSeriesTitle(d.label, d.title) }
      : d.labels;
  // Magnitude in a column's name ("_kdollars"): every number is drawn
  // in base units, and money columns are money. Read from the names at
  // every resolve, so notebooks saved before this get it too. StatCan
  // values arrive already multiplied out (see `columnMagnitude`).
  const scales: Record<string, number> = {};
  const units: Record<string, Unit> = { ...(d.units ?? {}) };
  if (d.source !== "statcan" && d.source !== "answer") {
    for (const c of Object.keys(d.rows[0] ?? {})) {
      const m = columnMagnitude(c);
      if (m.scale !== 1) scales[c] = m.scale;
      if (m.money && !units[c]) units[c] = "cad";
    }
  }
  return {
    source: d.source,
    units: Object.keys(units).length > 0 ? units : undefined,
    labels,
    flags: d.flags,
    categoryNames: d.categoryNames,
    scales: Object.keys(scales).length > 0 ? scales : undefined,
  };
}

/** The tables printed in a block's answer, as datasets (`answer:<n>`),
 * cited to the first source the answer cites. */
export function answerDatasets(block: StoredNotebookBlockQuery | null): ResultDataset[] {
  const result = block?.result;
  if (!result?.assistantText) return [];
  const cited = citedSources(result.assistantText, result.sources ?? [])[0];
  return parseMarkdownTables(result.assistantText)
    .map((t, i) => answerTableDataset(t, i, cited ? { title: cited.title, url: cited.url, source: cited.source } : undefined))
    .filter((d): d is ResultDataset => d !== null);
}

/** A table a chart can be made from: a tool result or a table printed in an answer. */
export interface NotebookTable {
  sourceBlockId: string;
  datasetId: string;
  /** The question it answers. */
  question: string;
  /** "Proactive Disclosure - Travel Expenses — by department, 2024–25". */
  label: string;
  kind: "data" | "answer";
  rows: number;
}

/** Every table in the notebook with at least one number to chart. */
export function notebookTables(blocks: StoredNotebookBlock[]): NotebookTable[] {
  const out: NotebookTable[] = [];
  for (const b of blocks) {
    if (b.type !== "query" || !b.result) continue;
    const question = b.question.trim() || "Untitled question";
    for (const d of b.result.datasets ?? []) {
      const numeric = d.rows.some((r) => Object.values(r).some((v) => typeof v === "number" || (typeof v === "string" && /^-?[\d,.]+$/.test(v.trim()) && v.trim() !== "")));
      if (!numeric) continue;
      out.push({
        sourceBlockId: b.id,
        datasetId: d.id,
        question,
        label: [d.title, d.label].filter(Boolean).join(" — "),
        kind: "data",
        rows: d.rows.length,
      });
    }
    for (const d of answerDatasets(b)) {
      out.push({ sourceBlockId: b.id, datasetId: d.id, question, label: d.label, kind: "answer", rows: d.rows.length });
    }
  }
  return out;
}

export interface ResolvedChart {
  dataset: ResultDataset;
  ctx?: ChartContext;
  spec: ChartSpec;
  model: ChartModel;
  title: string;
  subtitle: string;
  /** "Source: …" — always present: a chart without a citation is not
   * shown anywhere. */
  source: string;
  /** The tool's caveats and the chart's own small print. */
  notes: string[];
}

/**
 * Everything a chart block draws, resolved once: the dataset, the spec
 * with overrides, the grouped values, the title and the citation. The
 * block on screen, the PNG/SVG/CSV downloads and the PDF/Word/Markdown
 * exports all call this, so none of them can show a different chart.
 */
export function resolveChart(
  block: StoredNotebookBlockChart,
  blocks: StoredNotebookBlock[],
): ResolvedChart | null {
  const r = resolveChartModel(block, blocks);
  // Different kinds of record added into one bar (a salary plus travel
  // claims, "Total amount $134K" under a travel question) are drawn
  // nowhere: not on screen, not in a download, not in a document. The
  // block says why and offers one kind at a time (`chartRefusal`).
  if (!r || r.model.mixedKinds) return null;
  return finishChart(block, blocks, r);
}

function resolveChartModel(block: StoredNotebookBlockChart, blocks: StoredNotebookBlock[]) {
  const source = chartSource(blocks, block.sourceBlockId);
  const dataset = chartDataset(source, block.datasetId);
  if (!dataset) return null;
  const ctx = chartContext(dataset);
  const spec = resolveChartSpec(dataset.rows, block.overrides, ctx);
  if (!spec) return null;
  const model = buildChartModel(dataset.rows, spec, block.overrides, ctx);
  if (model.categories.length === 0) return null;
  return { source, dataset, ctx, spec, model };
}

/** Why a chart is not drawn, when the reason is that its rows mix kinds
 * of record: the kinds, so the block can offer one at a time. */
export interface ChartRefusal {
  column: string;
  /** "Record type". */
  columnLabel: string;
  kinds: { value: string; label: string; rows: number }[];
}

export function chartRefusal(block: StoredNotebookBlockChart, blocks: StoredNotebookBlock[]): ChartRefusal | null {
  const r = resolveChartModel(block, blocks);
  const mixed: MixedKinds | undefined = r?.model.mixedKinds;
  if (!mixed) return null;
  return {
    column: mixed.column,
    columnLabel: fieldLabel(mixed.column),
    kinds: mixed.values.map((v) => ({ value: v.value, label: kindLabel(v.value), rows: v.rows })),
  };
}

/**
 * The chart already drawn from answer table `n` of a question, if any:
 * one made with "Chart this table", or an auto chart planned from that
 * table (marked when planned; for older notebooks, recognised by
 * matching the table to the tool rows the chart draws).
 */
export function chartOfAnswerTable(
  blocks: StoredNotebookBlock[],
  sourceBlockId: string,
  n: number,
): StoredNotebookBlockChart | null {
  const charts = blocks.filter((b): b is StoredNotebookBlockChart => b.type === "chart" && b.sourceBlockId === sourceBlockId);
  const direct = charts.find((c) => c.datasetId === `answer:${n}` || c.answerTable === n);
  if (direct) return direct;
  const source = chartSource(blocks, sourceBlockId);
  const table = parseMarkdownTables(source?.result?.assistantText ?? "")[n];
  const datasets = source?.result?.datasets ?? [];
  if (!table || datasets.length === 0) return null;
  const m = matchAnswerTable(table, datasets);
  if (!m) return null;
  return (
    charts.find((c) => {
      if (c.datasetId !== m.dataset.id || c.answerTable !== undefined) return false;
      const resolved = resolveChart(c, blocks);
      return resolved?.spec.categoryColumn === m.categoryColumn;
    }) ?? null
  );
}

function finishChart(
  block: StoredNotebookBlockChart,
  blocks: StoredNotebookBlock[],
  { source, dataset, ctx, spec, model }: NonNullable<ReturnType<typeof resolveChartModel>>,
): ResolvedChart {
  const coverage = coverageNote(dataset);
  // The subtitle says what slice of the table this is, without
  // repeating the title: a StatCan series names its table, a facts
  // query its filters and period.
  // A StatCan chart's title already names the measure, place and
  // period; the table's full name is in the source line.
  const slice =
    dataset.source === "statcan"
      ? ""
      : dataset.label
          .split(", ")
          // "by X" describes the query; the chart may group by less
          // (summing a breakdown), so it states what is drawn.
          .map((p) => (p.startsWith("by ") ? (model.temporal ? `by ${model.categoryLabel.toLowerCase()}` : "") : p))
          .filter(Boolean)
          .join(", ");
  // Units ride on the value axis (columns, lines) or on every label
  // (bars, where "$703M" says it), not in the subtitle. A table from
  // the answer is not "Table 1 in the answer": it says where its
  // figures come from.
  const autoSubtitle = dataset.source === "answer" ? answerSubtitle(dataset) : capitalize(slice);
  const derived = dataset.source === "answer" ? derivedCheck(source, dataset) : null;
  const sourceLine = `Source: ${datasetCitation(dataset)}${coverage ? ` · ${coverage}` : ""}`;
  return {
    dataset,
    ctx,
    spec,
    model,
    title: block.overrides?.title?.trim() || autoTitle(model),
    subtitle: block.overrides?.subtitle ?? autoSubtitle,
    source: sourceLine,
    notes: [
      ...modelNotes(model),
      // Series stacked by hand are not known to be parts of one whole.
      ...(spec.type === "stacked" && (block.overrides?.series?.length ?? 0) > 1
        ? ["Stacked as chosen: each bar's length adds the series together."]
        : []),
      // The tool's "showing 10 of the groups" is about its query, and
      // reads as a contradiction beside the chart's own "Showing 5 of 10".
      ...(dataset.notes ?? []).map((n) =>
        sentenceCase(n.replace(/^showing (\d+) of the groups; totals cover all of them\.?$/i, "the source query returned the top $1 groups")),
      ),
      ...(derived ? [derived] : []),
      // A table in the answer edited by hand: the chart keeps the
      // figures as returned, and says so.
      ...(source && dataset.id.startsWith("answer:") && answerTableEdited(source, Number(dataset.id.slice(7)))
        ? [CHART_FROM_ORIGINAL_NOTE]
        : []),
    ],
  };
}

/** "Consumer Price Index, monthly…" for a table quoted from an answer
 * that cites one source; nothing when it cites none. */
function answerSubtitle(d: ResultDataset): string {
  return d.title && d.title !== "Table in the answer" ? `As printed in the answer, from ${d.title}` : "As printed in the answer";
}

/** A note when every rate in an answer table was re-derived from the
 * tool's rows and agrees. */
function derivedCheck(source: StoredNotebookBlockQuery | null, d: ResultDataset): string | null {
  const n = Number(d.id.slice("answer:".length));
  const table = parseMarkdownTables(source?.result?.assistantText ?? "")[n];
  if (!table) return null;
  const m = matchDerivedTable(table, source?.result?.datasets ?? [], chartContext);
  if (!m) return null;
  return `Checked: each value is the ${m.change} change in ${m.dataset.title}${m.dataset.label ? ` (${m.dataset.label})` : ""}, recomputed from the source rows.`;
}

/** The default title, with the period a time chart covers:
 * "Food prices (CPI), Canada, 2015–2025". */
function autoTitle(model: ResolvedChart["model"]): string {
  const base = defaultTitle(model);
  if (!model.temporal || model.categories.length < 2) return base;
  const first = model.categories[0].label;
  const last = model.categories[model.categories.length - 1].label;
  // Quarters with no year in them ("Q1 (Jan–Mar)"): the year is in the
  // column's name ("2025 quarter"), so the title names the grouping.
  if (!/\d{4}/.test(first)) return `${model.valueLabel} by ${model.categoryLabel.charAt(0).toLowerCase()}${model.categoryLabel.slice(1)}`;
  if (base.includes(first) || /\d{4}/.test(base)) return base;
  // Fiscal years already read as ranges ("2024–25"), so they join with "to".
  const span = /–/.test(first) ? `${first} to ${last}` : `${first}–${last}`;
  return `${base}, ${span}`;
}

function capitalize(s: string): string {
  const t = s.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

/** A tool's caveat as a sentence: capitalised, full stop. */
function sentenceCase(s: string): string {
  const t = capitalize(s);
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
}
