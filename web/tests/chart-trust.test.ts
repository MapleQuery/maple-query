/**
 * Charts that say what the question asked, and nothing false. Two real
 * notebooks from the December audit are the fixtures:
 *
 * - Doug Ford's travel, by quarter: the rows mix a salary, annual travel
 *   totals and travel claims. "Add chart" once summed the salary and the
 *   travel into "Total amount, $134K" under a travel question.
 * - Year-over-year CPI inflation since January 2024: the tool returned
 *   the index, the answer printed the rates. The auto chart once drew the
 *   index (153 → 169) from 2023.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { landed } from "./fixtures";
import { chartBlocksFor } from "../lib/turn-to-block";
import { chartDataset, chartOfAnswerTable, chartRefusal, resolveChart } from "../lib/notebook";
import { defaultChartOverrides, planCharts, questionYears } from "../lib/chart-plan";
import { matchDerivedTable } from "../lib/answer-check";
import { chartContext } from "../lib/notebook";
import { parseMarkdownTables } from "../lib/answer-tables";
import { buildChartModel, chartCsv, renderChartSvg, resolveChartSpec, type ChartOverrides } from "../lib/chart";
import { temporalKey } from "../lib/fields";
import { formatPeriod, valueFormatter } from "../lib/number-format";
import { PALETTES } from "../lib/chart-theme";
import type { StoredNotebookBlock, StoredNotebookBlockChart, StoredNotebookBlockQuery } from "../lib/storage";

const here = path.dirname(fileURLToPath(import.meta.url));
const block = (name: string): StoredNotebookBlockQuery =>
  JSON.parse(readFileSync(path.join(here, "fixtures", `${name}.json`), "utf8"));

const chart = (q: StoredNotebookBlockQuery, datasetId: string, overrides?: ChartOverrides): [StoredNotebookBlockChart, StoredNotebookBlock[]] => {
  const c: StoredNotebookBlockChart = { type: "chart", id: "c", sourceBlockId: q.id, datasetId, ...(overrides ? { overrides } : {}) };
  return [c, [q, c]];
};

// ---------------------------------------------------------------------------
// Never sum across record types
// ---------------------------------------------------------------------------

test("Ford travel: no auto chart from rows that mix salary and travel", () => {
  const q = block("block-ford-travel");
  assert.deepEqual(chartBlocksFor(q), []);
});

test("Ford travel: a chart that would add salary to travel is refused, with one kind offered at a time", () => {
  const q = block("block-ford-travel");
  const ds = q.result!.datasets!.at(-1)!;
  // What "Add chart" drew before: the inferred chart, by fiscal year.
  const [c, blocks] = chart(q, ds.id);
  assert.equal(resolveChart(c, blocks), null, "not drawn");
  const refusal = chartRefusal(c, blocks);
  assert.ok(refusal);
  assert.equal(refusal.column, "record_type");
  assert.deepEqual(refusal.kinds.map((k) => k.value).sort(), ["salary", "travel"]);
  // The summed figure never reaches a chart, a CSV or an image.
  const spec = resolveChartSpec(ds.rows, undefined, chartContext(ds))!;
  const model = buildChartModel(ds.rows, spec, undefined, chartContext(ds));
  assert.ok(model.mixedKinds, "the model knows it mixes kinds");
});

test("Ford travel: Add chart filters to travel and groups by quarter, matching the answer", () => {
  const q = block("block-ford-travel");
  const ds = chartDataset(q, q.result!.datasets!.at(-1)!.id)!;
  const o = defaultChartOverrides(ds, q.question);
  assert.deepEqual(o?.where, { column: "record_type", values: ["travel"] });
  assert.match(o?.categoryColumn ?? "", /^quarter:/);
  const [c, blocks] = chart(q, ds.id, o);
  const r = resolveChart(c, blocks);
  assert.ok(r);
  assert.deepEqual(r.model.categories.map((k) => k.label), ["2025 Q1", "2025 Q2", "2025 Q3", "2025 Q4"]);
  assert.deepEqual(r.model.series[0].values, [0, 330.41, 5378.15, 529.97]);
  assert.match(r.title, /^Travel: /);
  assert.ok(r.notes.some((n) => /^Only travel records/.test(n)), "the filter is said");
  const csv = chartCsv(r.model);
  assert.doesNotMatch(csv, /127312|133550/);
  assert.doesNotMatch(renderChartSvg(r.model), /\$13[34]/);
});

test("the record type is read from the question only when one kind is plainly asked for", () => {
  const q = block("block-ford-travel");
  const ds = q.result!.datasets!.at(-1)!;
  assert.equal(defaultChartOverrides(ds, "What did Doug Ford's office disclose?")?.where, undefined);
  assert.deepEqual(defaultChartOverrides(ds, "How much salary did Doug Ford get?")?.where, { column: "record_type", values: ["salary"] });
});

// ---------------------------------------------------------------------------
// The measure the question asked for
// ---------------------------------------------------------------------------

test("CPI YoY: the auto chart is the year-over-year rate the answer printed, checked against the index", () => {
  const q = block("block-cpi-yoy");
  const plan = planCharts({ question: q.question, answerText: q.result!.assistantText, datasets: q.result!.datasets! });
  assert.equal(plan.length, 1, "one chart: the rates, not the index as well");
  assert.equal(plan[0].datasetId, "answer:0");
  assert.equal(plan[0].answerTable, 0);
  const [c, blocks] = chart(q, "answer:0");
  const r = resolveChart(c, blocks)!;
  assert.equal(r.model.unit, "percent");
  assert.equal(r.model.categories[0].key, "2024-01", "starts where the question starts");
  assert.equal(r.model.series[0].values[0], 2.9);
  assert.ok(r.notes.some((n) => /^Checked: each value is the year-over-year change/.test(n)));
  assert.doesNotMatch(r.subtitle, /Table \d+ in the answer/);
});

test("rates are re-derived from the tool's rows before they are trusted", () => {
  const q = block("block-cpi-yoy");
  const [t] = parseMarkdownTables(q.result!.assistantText);
  const m = matchDerivedTable(t, q.result!.datasets!, chartContext);
  assert.ok(m);
  assert.equal(m.lag, 12);
  // One printed rate changed by a point: still nine in ten agree.
  const one = { ...t, rows: t.rows.map((r, i) => (i === 3 ? [r[0], "3.7%"] : r)) };
  assert.ok(matchDerivedTable(one, q.result!.datasets!, chartContext));
  // Made-up rates do not pass.
  const fake = { ...t, rows: t.rows.map((r) => [r[0], "5.0%"]) };
  assert.equal(matchDerivedTable(fake, q.result!.datasets!, chartContext), null);
});

test("a question about a rate never auto-charts the raw level", () => {
  const q = block("block-cpi-yoy");
  const noTable = q.result!.assistantText.replace(/\n\|[\s\S]*?\n\n/, "\n\n");
  assert.equal(parseMarkdownTables(noTable).length, 0);
  assert.deepEqual(planCharts({ question: q.question, answerText: noTable, datasets: q.result!.datasets! }), []);
});

test("a time chart respects the years the question names", () => {
  assert.deepEqual(questionYears("What was CPI inflation each month from January 2024 to the latest month?"), { from: 2024 });
  assert.deepEqual(questionYears("Unemployment from 2015 to 2024"), { from: 2015, to: 2024 });
  assert.deepEqual(questionYears("Travel in 2025"), { from: 2025, to: 2025 });
  assert.equal(questionYears("Who is the premier?"), null);
  const q = block("block-cpi-yoy");
  const ds = q.result!.datasets![0];
  const o = defaultChartOverrides(ds, q.question);
  assert.equal(o?.periodFrom, "2024-01");
  const [c, blocks] = chart(q, ds.id, o);
  assert.equal(resolveChart(c, blocks)!.model.categories[0].label, "Jan 2024");
});

// ---------------------------------------------------------------------------
// Time: quarters, months, fiscal years
// ---------------------------------------------------------------------------

test("quarters and fiscal periods are time, in order", () => {
  const order = (xs: string[]) => [...xs].sort((a, b) => (temporalKey(a) as number) - (temporalKey(b) as number));
  assert.deepEqual(order(["2025 Q3", "2024 Q4", "2025 Q1"]), ["2024 Q4", "2025 Q1", "2025 Q3"]);
  assert.deepEqual(order(["Q3 (Jul–Sep)", "Q1 (Jan–Mar)", "Q4 (Oct–Dec)", "Q2 (Apr–Jun)"]), ["Q1 (Jan–Mar)", "Q2 (Apr–Jun)", "Q3 (Jul–Sep)", "Q4 (Oct–Dec)"]);
  assert.deepEqual(order(["2025-26 Q2", "2025-26 Q1", "2024-25 Q4"]), ["2024-25 Q4", "2025-26 Q1", "2025-26 Q2"]);
  assert.deepEqual(order(["Q2 2025", "Q4 2024"]), ["Q4 2024", "Q2 2025"]);
  assert.deepEqual(order(["2025-26", "2023-24", "2024-25"]), ["2023-24", "2024-25", "2025-26"]);
  assert.equal(temporalKey("Quebec"), null);
});

test("an ISO month is a month, not a fiscal year", () => {
  assert.ok((temporalKey("2024-02") as number) > (temporalKey("2024-01") as number));
  assert.equal(formatPeriod("2024-01"), "Jan 2024");
  assert.equal(formatPeriod("2024-25"), "2024–25");
  assert.equal(formatPeriod("2011-12"), "2011–12");
});

test("Ford's answer table charts its quarters in time order, and Line is allowed", async () => {
  const { editorOptions } = await import("../lib/chart-editor");
  const q = block("block-ford-travel");
  const [c, blocks] = chart(q, "answer:0");
  const r = resolveChart(c, blocks)!;
  assert.equal(r.model.temporal, true);
  assert.deepEqual(r.model.categories.map((k) => k.label), ["Q1 (Jan–Mar)", "Q2 (Apr–Jun)", "Q3 (Jul–Sep)", "Q4 (Oct–Dec)"]);
  assert.equal(r.title, "Travel disclosed by 2025 quarter");
  assert.equal(editorOptions(r).types.find((t) => t.type === "line")?.enabled, true);
});

// ---------------------------------------------------------------------------
// Never trim silently
// ---------------------------------------------------------------------------

test("switching a 47-month line to columns keeps all 47 periods", () => {
  const q = block("block-cpi-yoy");
  const ds = q.result!.datasets![0];
  const [line, lb] = chart(q, ds.id);
  const [col, cb] = chart(q, ds.id, { type: "bar", orientation: "vertical" });
  const a = resolveChart(line, lb)!;
  const b = resolveChart(col, cb)!;
  assert.equal(a.model.type, "line");
  assert.equal(b.model.categories.length, a.model.categories.length);
  assert.equal(b.model.categories.length, 47);
  assert.equal(b.model.omitted, 0);
});

test("a cap is always said, with how many are left out", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ name: `Group ${i + 1}`, value: 1000 - i }));
  const spec = resolveChartSpec(rows)!;
  const capped = buildChartModel(rows, spec);
  assert.equal(capped.categories.length, 10);
  assert.equal(capped.omitted, 20);
  assert.equal(capped.capped, false, "All can lift it");
  const all = buildChartModel(rows, spec, { topN: 0 });
  assert.equal(all.categories.length, 30);
});

// ---------------------------------------------------------------------------
// No duplicate charts
// ---------------------------------------------------------------------------

test("Chart this table finds the chart already drawn from that table", () => {
  const q = block("block-cpi-yoy");
  const auto = chartBlocksFor(q);
  const blocks: StoredNotebookBlock[] = [q, ...auto];
  assert.equal(chartOfAnswerTable(blocks, q.id, 0)?.id, auto[0].id, "the auto chart is that table's chart");
  const ford = block("block-ford-travel");
  const [c, fb] = chart(ford, "answer:0");
  assert.equal(chartOfAnswerTable(fb, ford.id, 0)?.id, c.id);
  assert.equal(chartOfAnswerTable([ford], ford.id, 0), null);
});

test("an older notebook's auto chart of the answer's table is recognised without a marker", () => {
  const { blocks } = landed("travel-ckan");
  const legacy = blocks.map((b) => {
    if (b.type !== "chart") return b;
    const copy = { ...b };
    delete copy.answerTable;
    return copy;
  });
  const autoChart = legacy.find((b) => b.type === "chart")!;
  assert.equal(chartOfAnswerTable(legacy, "q", 0)?.id, autoChart.id);
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test("column names that do not fit turn the chart to bars across; none is dropped", () => {
  const rows = [
    "Immigration, Refugees and Citizenship Canada",
    "Indigenous Services Canada",
    "Crown-Indigenous Relations and Northern Affairs Canada",
    "Innovation, Science and Economic Development Canada",
    "Global Affairs Canada",
    "Natural Resources Canada",
  ].map((name, i) => ({ name, value: 1e9 * (6 - i) }));
  const spec = resolveChartSpec(rows)!;
  const model = buildChartModel(rows, spec, { type: "bar", orientation: "vertical" });
  const svg = renderChartSvg(model, { width: 560 });
  // Every bar has its name (or the start of it) beside it.
  for (const r of rows) assert.ok(svg.includes(`<title>${r.name.replace(/&/g, "&amp;")}</title>`), r.name);
  assert.match(svg, /text-anchor="end"/, "names right-aligned beside bars across");
  // Short names stay as columns, every one labelled.
  const short = ["ON", "QC", "BC", "AB", "MB"].map((name, i) => ({ name, value: 10 - i }));
  const s2 = renderChartSvg(buildChartModel(short, resolveChartSpec(short)!, { type: "bar", orientation: "vertical" }), { width: 560 });
  for (const r of short) assert.match(s2, new RegExp(`>${r.name}</text>`));
});

test("the highlighted period is always labelled on a thinned axis", () => {
  const q = block("block-cpi-yoy");
  const ds = q.result!.datasets![0];
  const [c, blocks] = chart(q, ds.id, { highlight: "2024-06" });
  const svg = renderChartSvg(resolveChart(c, blocks)!.model, { width: 400 });
  assert.match(svg, />Jun 2024<\/text>/);
});

test("one chart, one precision", () => {
  const f = valueFormatter([10.9, 9.74], "number");
  assert.deepEqual([f(10.9), f(9.74)], ["10.9", "9.7"]);
  const p = valueFormatter([3, 2.9], "percent");
  assert.deepEqual([p(3), p(2.9)], ["3.0%", "2.9%"]);
  const w = valueFormatter([3, 4], "percent");
  assert.equal(w(3), "3%");
});

test("colour presets come from the chart theme", () => {
  const q = block("block-cpi-yoy");
  const [c, blocks] = chart(q, "answer:0", { palette: "cb" });
  const r = resolveChart(c, blocks)!;
  assert.equal(r.model.series[0].color, PALETTES.cb.colors[0]);
  assert.ok(renderChartSvg(r.model).includes(PALETTES.cb.colors[0]));
});

test("period labels never touch, even at the edge of a small chart", () => {
  const q = block("block-cpi-yoy");
  const [c, blocks] = chart(q, "answer:0");
  const model = resolveChart(c, blocks)!.model;
  for (const width of [300, 360, 480, 640]) {
    const svg = renderChartSvg({ ...model, size: "s" }, { width });
    const labels = Array.from(svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*text-anchor="(start|middle|end)"[^>]*>([A-Z][a-z]{2} \d{4})<\/text>/g));
    assert.ok(labels.length >= 2, `labels at ${width}`);
    const boxes = labels
      .map((m) => {
        const x = Number(m[1]);
        const w = m[4].length * 6;
        return m[3] === "start" ? [x, x + w] : m[3] === "end" ? [x - w, x] : [x - w / 2, x + w / 2];
      })
      .sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i][0] >= boxes[i - 1][1], `overlap at ${width}: ${JSON.stringify(boxes)}`);
  }
});
