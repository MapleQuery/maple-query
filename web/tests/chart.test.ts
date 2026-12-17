import { test } from "node:test";
import assert from "node:assert/strict";
import { answerText, sourceFrames } from "./fixtures";
import { datasetsFromFrames, humanSeriesTitle } from "../lib/datasets";
import { chartBlocksFor, citedSources } from "../lib/turn-to-block";
import { resolveChart, type ResolvedChart } from "../lib/notebook";
import { availableTypes, buildChartModel, chartCsv, inferChartSpec, renderChartSvg } from "../lib/chart";
import type { StoredNotebookBlock, StoredNotebookBlockChart, StoredNotebookBlockQuery } from "../lib/storage";

/** The notebook a fixture answer lands as: its question block and auto charts. */
function landed(name: string): { blocks: StoredNotebookBlock[]; charts: ResolvedChart[] } {
  const datasets = datasetsFromFrames(sourceFrames(name), []);
  const q: StoredNotebookBlockQuery = {
    type: "query",
    id: "q",
    question: name,
    conversationId: "c",
    state: "done",
    result: { assistantText: answerText(name), sql: "", rows: datasets.at(-1)?.rows ?? [], packageIds: [], datasets },
  };
  const blocks: StoredNotebookBlock[] = [q, ...chartBlocksFor(q)];
  const charts = blocks
    .filter((b): b is StoredNotebookBlockChart => b.type === "chart")
    .map((b) => resolveChart(b, blocks))
    .filter((c): c is ResolvedChart => c !== null);
  return { blocks, charts };
}

test("rankings become sorted horizontal bars, top 10, in dollars", () => {
  const { charts } = landed("spending");
  const dept = charts.find((c) => c.spec.categoryColumn === "department_name");
  assert.ok(dept, "a chart by department");
  assert.equal(dept.model.type, "bar");
  assert.equal(dept.model.orientation, "horizontal");
  assert.equal(dept.model.unit, "cad");
  assert.equal(dept.model.categories.length, 10);
  const values = dept.model.series[0].values as number[];
  assert.deepEqual(values, [...values].sort((a, b) => b - a), "largest first");
  assert.ok(dept.notes.some((n) => /Showing 10 of|top 10 groups/.test(n)), "says it is a top 10");
  // Not a pie: shares of a whole are offered as bars or a table only.
  assert.ok(!availableTypes(dept.dataset.rows, dept.spec, dept.ctx).includes("line"));
});

test("commodity codes print as words", () => {
  const { charts } = landed("spending");
  const commodity = charts.find((c) => c.spec.categoryColumn === "commodity_type");
  assert.ok(commodity);
  assert.deepEqual(
    commodity.model.categories.map((c) => c.label).sort(),
    ["Construction", "Goods", "Services"],
  );
});

test("a StatCan time series becomes a line in percent, cited with its table", () => {
  const { charts } = landed("statcan");
  assert.equal(charts.length, 1);
  const [c] = charts;
  assert.equal(c.model.type, "line");
  assert.equal(c.model.unit, "percent");
  assert.equal(c.model.categories[0].label, "2015");
  assert.match(c.source, /Statistics Canada, .*\(table 14-10-0375-01\)/);
  assert.match(c.source, /2015 to 2024/);
});

test("fiscal-year totals are columns in time order with in-progress years flagged", () => {
  const { charts } = landed("politician");
  const travel = charts.find((c) => c.spec.categoryColumn === "fiscal_year");
  assert.ok(travel);
  assert.equal(travel.model.type, "bar");
  assert.equal(travel.model.orientation, "vertical");
  const labels = travel.model.categories.map((c) => c.label);
  assert.deepEqual(labels, [...labels].sort(), "time order, not size order");
  assert.ok(labels.every((l) => /^\d{4}–\d{2}$/.test(l)), "fiscal years written 2024–25");
  assert.ok(travel.model.categories.find((c) => c.label === "2026–27")?.flag, "partial year flagged");
  assert.ok(travel.notes.some((n) => n.startsWith("* 2026–27")));
});

test("every chart carries a source line", () => {
  for (const name of ["spending", "statcan", "politician", "provincial"]) {
    const { charts } = landed(name);
    assert.ok(charts.length > 0, `${name} charts`);
    for (const c of charts) assert.match(c.source, /^Source: /);
  }
});

test("overrides change the form without changing a number", () => {
  const { blocks } = landed("spending");
  const chart = blocks.find((b): b is StoredNotebookBlockChart => b.type === "chart")!;
  const auto = resolveChart(chart, blocks)!;
  const asTable = resolveChart({ ...chart, overrides: { type: "table", topN: 0 } }, blocks)!;
  assert.equal(asTable.model.type, "table");
  assert.equal(renderChartSvg(asTable.model), "", "a table is not drawn as an SVG");
  const total = (c: ResolvedChart) => (c.model.series[0].values as number[]).reduce((a, b) => a + b, 0);
  assert.ok(total(asTable) >= total(auto));
  assert.equal(asTable.model.series[0].values[0], auto.model.series[0].values[0]);
});

test("too few groups to compare is not charted", () => {
  const rows = [{ department_name: "Only one", value: 12 }];
  assert.equal(inferChartSpec(rows), null);
});

test("a monthly series with many points is a line, a short ranking is bars", () => {
  const months = Array.from({ length: 24 }, (_, i) => ({
    period: `2023-${String((i % 12) + 1).padStart(2, "0")}`.replace("2023", String(2023 + Math.floor(i / 12))),
    value: 100 + i,
  }));
  const spec = inferChartSpec(months);
  assert.equal(spec?.type, "line");
  const ranking = ["A", "B", "C", "D"].map((name, i) => ({ recipient: name, value: (i + 1) * 1000 }));
  assert.equal(inferChartSpec(ranking)?.type, "bar");
});

test("CSV is the drawn numbers, unformatted, with readable labels", () => {
  const { charts } = landed("politician");
  const travel = charts.find((c) => c.spec.categoryColumn === "fiscal_year")!;
  const csv = chartCsv(travel.model).trim().split("\n");
  assert.equal(csv[0], "Fiscal year,Travel expenses,Note");
  assert.match(csv[1], /^2021–22,\d+(\.\d+)?,$/);
});

test("rendered SVG is standalone and sized", () => {
  const { charts } = landed("statcan");
  const svg = renderChartSvg(charts[0].model, { width: 640 });
  assert.match(svg, /^<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]+width="640"/);
  assert.ok(!/NaN|undefined/.test(svg));
  assert.equal(buildChartModel(charts[0].dataset.rows, charts[0].spec, {}, charts[0].ctx).type, "line");
});

test("StatCan titles read measure, qualifiers, place, period", () => {
  assert.equal(landed("statcan").charts[0].title, "Unemployment rate, age 15+, Canada, 2015–2024");
  assert.equal(landed("provincial").charts[0].title, "Ontario health spending, 2016–2025");
  assert.equal(
    humanSeriesTitle("Canada; Food", "Consumer Price Index, annual average, not seasonally adjusted"),
    "Food prices (CPI), Canada",
  );
  // The table's name is in the source line, not the subtitle.
  const c = landed("statcan").charts[0];
  assert.equal(c.subtitle, "");
  assert.match(c.source, /Employment and unemployment rate, annual/);
});

test("sources shown are the ones the answer cites", () => {
  const sources = [
    { tableId: "facts.grants", title: "Grants and Contributions", url: "https://open.canada.ca/data/en/dataset/432527ab", source: "facts" },
    { tableId: "14-10-0375-01", title: "Employment rate", url: "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1410037501", source: "statcan" },
  ];
  const text = "Health Canada paid $4.5B [Grants and Contributions (open.canada.ca)](https://open.canada.ca/data/en/dataset/432527ab).";
  assert.deepEqual(citedSources(text, sources).map((s) => s.tableId), ["facts.grants"]);
  assert.equal(citedSources("No links here.", sources).length, 2, "nothing matched: keep the list");
});
