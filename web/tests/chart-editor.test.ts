import { test } from "node:test";
import assert from "node:assert/strict";
import { answerText, landed } from "./fixtures";
import {
  aggregateOverrides,
  annotationOverrides,
  compactOverrides,
  editorOptions,
  editorTypeOf,
  filterOverrides,
  seriesOverrides,
  typeOverrides,
} from "../lib/chart-editor";
import { chartCsv, renderChartSvg, type ChartOverrides } from "../lib/chart";
import { CHART_THEME } from "../lib/chart-theme";
import { notebookTables, resolveChart } from "../lib/notebook";
import { defaultChartOverrides } from "../lib/chart-plan";
import { answerTableDataset, parseMarkdownTables } from "../lib/answer-tables";
import { buildReport } from "../lib/report";
import { notebooks, type StoredNotebook, type StoredNotebookBlock, type StoredNotebookBlockChart } from "../lib/storage";

/**
 * A fixture's notebook with its first chart edited: `overrides` on top of
 * the automatic chart's own, as the editor writes them. `null` clears
 * every override (Reset with nothing to fall back on).
 */
function edited(name: string, overrides: ChartOverrides | undefined | null) {
  const { blocks } = landed(name);
  const i = blocks.findIndex((b) => b.type === "chart");
  const auto = blocks[i] as StoredNotebookBlockChart;
  const merged = overrides === null ? undefined : { ...auto.overrides, ...overrides };
  const chart = { ...auto, overrides: merged && Object.keys(merged).length ? merged : undefined };
  const next = [...blocks];
  next[i] = chart;
  const resolved = resolveChart(chart, next);
  assert.ok(resolved, `${name} resolves`);
  return { blocks: next, block: chart, chart: resolved };
}

// ---------------------------------------------------------------------------
// Editor state → chart
// ---------------------------------------------------------------------------

test("type: column is a vertical bar, and reads back as column", () => {
  const { chart } = edited("spending", typeOverrides("column"));
  assert.equal(chart.model.type, "bar");
  assert.equal(chart.model.orientation, "vertical");
  assert.equal(editorTypeOf(chart.model.type, chart.model.orientation), "column");
  assert.equal(edited("spending", typeOverrides("bar")).chart.model.orientation, "horizontal");
});

test("type: line needs a time axis, and says so", () => {
  const ranking = edited("spending", undefined).chart;
  const line = editorOptions(ranking).types.find((t) => t.type === "line");
  assert.equal(line?.enabled, false);
  assert.match(line?.reason ?? "", /time/);
  const series = edited("statcan", undefined).chart;
  assert.equal(editorOptions(series).types.find((t) => t.type === "line")?.enabled, true);
  assert.equal(editorOptions(series).temporal, true);
});

test("value fields carry their units, magnitude already applied", () => {
  const { chart } = edited("travel-ckan", undefined);
  const opts = editorOptions(chart, {});
  const ops = opts.valueFields.find((f) => f.column === "sum_operational_activities_kdollars");
  assert.equal(ops?.unit, "cad");
  assert.doesNotMatch(ops?.label ?? "", /kdollars/i);
});

test("filter: an include list draws only those groups and says how many", () => {
  const base = edited("spending", undefined).chart;
  const keys = editorOptions(base).groups.map((g) => g.key);
  assert.ok(keys.length > 3);
  const picked = keys.slice(0, 2);
  const o = filterOverrides(picked, keys, {});
  assert.deepEqual(o.include, picked);
  const { chart } = edited("spending", o);
  assert.deepEqual(
    chart.model.categories.map((c) => c.key).sort(),
    [...picked].sort(),
  );
  assert.ok(chart.notes.some((n) => /Filtered: 2 of/.test(n)), chart.notes.join(" | "));
  // Everything ticked again clears the filter.
  assert.equal(filterOverrides(keys, keys, o).include, undefined);
});

test("filter: a period range trims a time series", () => {
  const base = edited("statcan", undefined).chart;
  const periods = editorOptions(base).periods;
  assert.ok(periods.length >= 4);
  const from = periods[1];
  const to = periods[periods.length - 2];
  const { chart } = edited("statcan", { periodFrom: from, periodTo: to });
  const labels = chart.model.categories.map((c) => c.key);
  assert.equal(labels[0], from);
  assert.equal(labels[labels.length - 1], to);
});

/** A notebook of one question whose answer is `rows`, charted by `overrides`. */
function synthetic(rows: Record<string, unknown>[], overrides: ChartOverrides) {
  const q: StoredNotebookBlock = {
    type: "query",
    id: "q",
    question: "q",
    conversationId: "c",
    state: "done",
    result: {
      assistantText: "",
      sql: "",
      rows,
      packageIds: [],
      datasets: [{ id: "d", source: "ckan", title: "Grants", label: "", rows }],
    },
  };
  const block: StoredNotebookBlockChart = { type: "chart", id: "k", sourceBlockId: "q", datasetId: "d", overrides };
  const chart = resolveChart(block, [q, block]);
  assert.ok(chart);
  return chart;
}

const GRANTS = ["Ontario", "Quebec", "Alberta", "Manitoba"].flatMap((province, i) =>
  [2022, 2023, 2024].map((year, j) => ({
    province,
    year,
    amount_cad: 1_000_000 * (i + 1) + 10_000 * j,
    approval_rate: 40 + i + j,
  })),
);

test("aggregation: sum and average only where the numbers add up, with a note", () => {
  const dollars = synthetic(GRANTS, { categoryColumn: "province", valueColumn: "amount_cad" });
  assert.equal(dollars.model.combined, true);
  const opts = editorOptions(dollars);
  assert.equal(opts.aggregates.find((a) => a.value === "sum")?.enabled, true);
  assert.equal(opts.aggregates.find((a) => a.value === "avg")?.enabled, true);
  const ontario = dollars.model.categories.findIndex((c) => c.key === "Ontario");
  assert.equal(dollars.model.series[0].values[ontario], 3_030_000);

  const avg = synthetic(GRANTS, aggregateOverrides("avg", { categoryColumn: "province", valueColumn: "amount_cad" }));
  assert.equal(avg.model.series[0].values[avg.model.categories.findIndex((c) => c.key === "Ontario")], 1_010_000);
  assert.ok(avg.notes.some((n) => /averag/i.test(n)), avg.notes.join(" | "));

  // A rate does not add up: the editor will not offer to sum or average it.
  const rates = synthetic(GRANTS, { categoryColumn: "province", valueColumn: "approval_rate" });
  const rateOpts = editorOptions(rates);
  assert.equal(rateOpts.aggregates.find((a) => a.value === "sum")?.enabled, false);
  assert.equal(rateOpts.aggregates.find((a) => a.value === "avg")?.enabled, false);
  assert.ok(rateOpts.aggregates.find((a) => a.value === "sum")?.reason);

  // One row per group: nothing to combine, so only "none" and count.
  const flat = editorOptions(edited("spending", undefined).chart);
  assert.deepEqual(flat.aggregates.map((a) => a.value), ["none", "count"]);
});

test("series: two same-unit numbers stack; one series is a plain bar", () => {
  const { chart } = edited("travel-ckan", undefined);
  const cad = editorOptions(chart).valueFields.filter((f) => f.unit === "cad").map((f) => f.column);
  assert.ok(cad.length >= 2);
  const stacked = edited("travel-ckan", seriesOverrides(cad.slice(0, 2), typeOverrides("stacked"))).chart;
  assert.equal(stacked.model.type, "stacked");
  assert.equal(stacked.model.series.length, 2);
  assert.ok(stacked.notes.some((n) => /Stacked as chosen/.test(n)));
});

test("text, highlight, note and number format reach the SVG and CSV", () => {
  const base = edited("travel-ckan", undefined).chart;
  const rcmp = base.model.categories.find((c) => c.label === "Royal Canadian Mounted Police");
  assert.ok(rcmp);
  const o: ChartOverrides = annotationOverrides([{ category: rcmp.key, text: "  Includes contract policing  " }], {
    title: "Where travel money went",
    subtitle: "2024–25",
    highlight: rcmp.key,
    numberFormat: "full",
    categoryAxisLabel: "Organization",
  });
  assert.equal(o.annotations?.[0].text, "Includes contract policing");
  const { chart } = edited("travel-ckan", o);
  assert.equal(chart.title, "Where travel money went");
  assert.equal(chart.subtitle, "2024–25");
  const svg = renderChartSvg(chart.model, { frame: { title: chart.title, subtitle: chart.subtitle, source: chart.source } });
  assert.ok(svg.includes(CHART_THEME.highlight), "highlighted bar is red");
  assert.ok(svg.includes(CHART_THEME.rest), "the rest are ink");
  assert.match(svg, /Includes contract policing/);
  assert.match(svg, /\$97,524,000/);
  assert.match(svg, /Organization/);
  assert.match(svg, /Source:/);
  assert.match(chartCsv(chart.model), /97524000/);
});

test("reset: empty overrides give back the automatic chart", () => {
  const auto = edited("spending", null).chart;
  const mine = edited("spending", { title: "Mine", type: "table", numberFormat: "full" }).chart;
  assert.equal(mine.title, "Mine");
  const reset = edited("spending", compactOverrides({})).chart;
  assert.equal(reset.title, auto.title);
  assert.equal(renderChartSvg(reset.model), renderChartSvg(auto.model));
  assert.deepEqual(compactOverrides({ title: undefined, include: [] as string[] }), {});
});

// ---------------------------------------------------------------------------
// Adding a chart
// ---------------------------------------------------------------------------

test("every structured table in the notebook can be charted", () => {
  const { blocks } = landed("travel-ckan");
  const tables = notebookTables(blocks);
  assert.ok(tables.some((t) => t.kind === "data"));
  assert.ok(tables.some((t) => t.kind === "answer" && t.datasetId === "answer:0"));
  const web = notebookTables(landed("provincial-web").blocks);
  assert.deepEqual(web.map((t) => t.kind), ["answer"]);
});

test("a new chart of an answer table drops its subtotal rows and its ($000)", () => {
  const [t] = parseMarkdownTables(answerText("provincial-web"));
  const d = answerTableDataset(t, 0, undefined);
  assert.ok(d);
  const o = defaultChartOverrides(d);
  assert.ok(o?.exclude?.some((k) => /total/i.test(k)), JSON.stringify(o));
  assert.ok(!Object.values(d.labels ?? {}).some((l) => /\(\$000\)/.test(l)));
});

// ---------------------------------------------------------------------------
// Persistence and export
// ---------------------------------------------------------------------------

function withFakeStorage<T>(run: () => T): T {
  const store = new Map<string, string>();
  const g = globalThis as { window?: unknown };
  const had = "window" in g;
  const prev = g.window;
  g.window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
    },
  };
  try {
    return run();
  } finally {
    if (had) g.window = prev;
    else delete g.window;
  }
}

test("edits persist: saved, reloaded, and drawn the same", () => {
  const o: ChartOverrides = { title: "Edited", highlight: "Royal Canadian Mounted Police", numberFormat: "compact", topN: 3 };
  const { blocks, block } = edited("travel-ckan", o);
  const nb: StoredNotebook = {
    id: "00000000-0000-4000-8000-0000000000aa",
    title: "Travel",
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    blocks,
  };
  const loaded = withFakeStorage(() => {
    notebooks.save(nb);
    return notebooks.load(nb.id);
  });
  assert.ok(loaded);
  const chart = loaded.blocks.find((b): b is StoredNotebookBlockChart => b.type === "chart");
  assert.deepEqual(chart?.overrides, block.overrides);
  assert.equal(chart?.overrides?.title, "Edited");
  const before = resolveChart(blocks.find((b): b is StoredNotebookBlockChart => b.type === "chart")!, blocks)!;
  const after = resolveChart(chart!, loaded.blocks as StoredNotebookBlock[])!;
  assert.equal(after.title, "Edited");
  assert.equal(after.model.categories.length, 3);
  assert.equal(renderChartSvg(after.model), renderChartSvg(before.model));
});

test("exports draw the edited chart, and a ragged answer table stays square", () => {
  const rcmp = "Royal Canadian Mounted Police";
  const { blocks } = edited("travel-ckan", {
    title: "Edited for export",
    highlight: rcmp,
    annotations: [{ category: rcmp, text: "Biggest" }],
  });
  const report = buildReport(
    { id: "n", title: "T", createdAt: "", updatedAt: "", blocks },
    {},
  );
  const chart = report.nodes.find((n) => n.kind === "chart");
  assert.ok(chart && chart.kind === "chart");
  assert.equal(chart.title, "Edited for export");
  assert.ok(chart.svg.includes(CHART_THEME.highlight));
  assert.match(chart.svg, /Biggest/);
  assert.ok(chart.caption.some((c) => /^Source:/.test(c)), "source line is kept");
  // The answer's table has a citation cell past its header; every row is
  // cut to the header's width (pdfmake hangs on a ragged table).
  for (const n of report.nodes) {
    if (n.kind === "table") for (const r of n.rows) assert.equal(r.length, n.columns.length);
  }
});

// ---------------------------------------------------------------------------
// Guards: the editor offers only what is honest for these numbers
// ---------------------------------------------------------------------------

test("% is offered only for percentages; a stored % on dollars draws as dollars", async () => {
  const { numberFormatsFor } = await import("../lib/chart-editor");
  const { chart, block } = edited("travel-ckan", {});
  const opts = editorOptions(chart, block.overrides);
  const pct = opts.numberFormats.find((f) => f.value === "percent")!;
  assert.equal(chart.model.unit, "cad");
  assert.equal(pct.enabled, false);
  assert.match(pct.reason ?? "", /dollars/);
  assert.equal(numberFormatsFor("percent").find((f) => f.value === "percent")?.enabled, true);
  // A notebook saved with the old, unguarded "%" on dollars.
  const forced = edited("travel-ckan", { numberFormat: "percent" });
  assert.equal(forced.chart.model.numberFormat, "auto");
  assert.doesNotMatch(renderChartSvg(forced.chart.model), /\d%/);
});

test("sorting a line by value is disabled, with the reason", () => {
  const { chart, block } = edited("statcan", {});
  assert.equal(chart.model.type, "line");
  const opts = editorOptions(chart, block.overrides);
  assert.equal(opts.sort.enabled, false);
  assert.match(opts.sort.reason ?? "", /time order/);
  const bars = edited("travel-ckan", {});
  assert.equal(editorOptions(bars.chart, bars.block.overrides).sort.enabled, true);
});

test("Show offers 3, 5, 10 and All; smallest first reads First N", () => {
  const big = edited("travel-ckan", { topN: 0 });
  const opts = editorOptions(big.chart, big.block.overrides);
  assert.deepEqual(opts.topOptions, [3, 5, 10].filter((n) => n < big.chart.model.totalGroups));
  assert.equal(opts.topWord, "Top");
  const asc = edited("travel-ckan", { sort: "asc", topN: 3 });
  assert.equal(editorOptions(asc.chart, asc.block.overrides).topWord, "First");
  assert.equal(asc.chart.model.categories.length, 3);
});
