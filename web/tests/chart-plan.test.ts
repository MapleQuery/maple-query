import { test } from "node:test";
import assert from "node:assert/strict";
import { answerText, landed, questionOf, sourceFrames } from "./fixtures";
import { datasetsFromFrames, type ResultDataset } from "../lib/datasets";
import { planCharts } from "../lib/chart-plan";
import { chartContext } from "../lib/notebook";
import { buildChartModel, chartCsv, inferChartSpec, renderChartSvg } from "../lib/chart";
import { columnMagnitude } from "../lib/fields";
import { answerTableDataset, parseCellNumber, parseMarkdownTables } from "../lib/answer-tables";
import { formatAs } from "../lib/number-format";

const plan = (name: string, datasets = datasetsFromFrames(sourceFrames(name))) =>
  planCharts({ question: questionOf(name), answerText: answerText(name), datasets });

// ---------------------------------------------------------------------------
// Units: magnitude carried in a column name is never dropped
// ---------------------------------------------------------------------------

test("column names that carry a magnitude scale to base units", () => {
  assert.deepEqual(columnMagnitude("minister_kdollars"), { scale: 1e3, money: true });
  assert.deepEqual(columnMagnitude("sum_operational_activities_kdollars"), { scale: 1e3, money: true });
  assert.equal(columnMagnitude("expenditures_thousands").scale, 1e3);
  assert.equal(columnMagnitude("budget_millions").scale, 1e6);
  assert.equal(columnMagnitude("Amount ($000)").scale, 1e3);
  assert.equal(columnMagnitude("Value (x 1,000)").scale, 1e3);
  assert.equal(columnMagnitude("2025/26 Estimates ($000)").scale, 1e3);
  for (const plain of ["value", "contract_value", "count", "year", "amount_cad", "total_value"]) {
    assert.equal(columnMagnitude(plain).scale, 1, plain);
  }
});

test("a kdollars column charts in dollars: $97.5M, not $97,524", () => {
  const { charts } = landed("travel-ckan");
  assert.equal(charts.length, 1);
  const c = charts[0];
  assert.equal(c.model.unit, "cad");
  const rcmp = c.model.categories.findIndex((k) => k.label === "Royal Canadian Mounted Police");
  assert.equal(c.model.series[0].values[rcmp], 97_524_000);
  assert.equal(formatAs(97_524_000, "cad"), "$97.5M");
  assert.match(renderChartSvg(c.model), /\$97\.5M/);
  assert.match(chartCsv(c.model), /Royal Canadian Mounted Police,97524000/);
  assert.doesNotMatch(c.title, /kdollars/i);
});

test("StatCan values are already in base units and are not scaled again", () => {
  const [d] = datasetsFromFrames(sourceFrames("provincial"));
  assert.equal(chartContext(d)?.scales, undefined);
  const { charts } = landed("provincial");
  assert.equal(charts[0].model.series[0].values[0], 53_476_000_000);
});

// ---------------------------------------------------------------------------
// What gets charted
// ---------------------------------------------------------------------------

test("the chart shows what the answer's table shows, from the tool's rows", () => {
  const [p] = plan("travel-ckan");
  assert.equal(p.reason, "answer-table");
  assert.equal(p.overrides?.valueColumn, "sum_operational_activities_kdollars");
  assert.deepEqual(p.overrides?.include, [
    "Royal Canadian Mounted Police",
    "Global Affairs Canada",
    "Fisheries and Oceans Canada",
    "Canada Border Services Agency",
    "Environment and Climate Change Canada",
  ]);
  // Not the minister column the old inference picked.
  assert.notEqual(p.overrides?.valueColumn, "minister_kdollars");
});

test("rows the tool did not rank by the measure are never drawn as a ranking", () => {
  const all = datasetsFromFrames(sourceFrames("travel-ckan"));
  // The five rows filtered to 2025 and sorted by organisation name.
  const alphabetical = all.find((d) => d.rows.length === 5) as ResultDataset;
  assert.equal(alphabetical.rankedBy, "owner_org_title");
  assert.deepEqual(planCharts({ question: questionOf("travel-ckan"), answerText: "", datasets: [alphabetical] }), []);
  // The grouped read, ranked by operational activities, charts that measure.
  const ranked = all.find((d) => d.rankedBy === "sum_operational_activities_kdollars") as ResultDataset;
  const [p] = planCharts({ question: "Which departments spent most on travel?", answerText: "", datasets: [ranked] });
  assert.equal(p.reason, "ranking");
  assert.equal(p.overrides?.valueColumn, "sum_operational_activities_kdollars");
});

test("record counts are not auto-charted unless the question asks for counts", () => {
  const counts = datasetsFromFrames(sourceFrames("travel-ckan")).find((d) => d.rows[0] && "count" in d.rows[0] && "year" in d.rows[0]) as ResultDataset;
  assert.ok(counts);
  assert.deepEqual(planCharts({ question: "Which departments spent the most on travel?", answerText: "", datasets: [counts] }), []);
  assert.equal(planCharts({ question: "How many records are there per year?", answerText: "", datasets: [counts] }).length, 1);
});

test("a web-only answer gets no chart, even with a table in it", () => {
  assert.equal(datasetsFromFrames(sourceFrames("provincial-web")).every((d) => d.source === "web"), true);
  assert.equal(parseMarkdownTables(answerText("provincial-web")).length > 0, true);
  assert.deepEqual(plan("provincial-web"), []);
});

test("at most three charts, most relevant first; spread of answer shapes", () => {
  const facts = landed("travel-facts").charts;
  assert.equal(facts.length, 1);
  assert.equal(facts[0].model.type, "bar");
  assert.equal(facts[0].model.categories[0].label, "Global Affairs Canada");

  const statcan = landed("statcan").charts;
  assert.equal(statcan[0].model.type, "line");

  const pm = landed("politician").charts;
  assert.ok(pm.length >= 1 && pm.every((c) => c.model.temporal), "politician: time series only, no ranking of a few records");

  for (const name of ["travel-ckan", "travel-facts", "spending", "statcan", "provincial", "politician", "provincial-web"]) {
    assert.ok(plan(name).length <= 3, name);
  }
});

test("parts stack only when they add up to the total in every row", () => {
  // Travel claim components miss the claim total by $40K for National
  // Defence: drawing them end to end would show a total nobody reported.
  const [d] = datasetsFromFrames(sourceFrames("travel-facts"));
  assert.equal(inferChartSpec(d.rows, chartContext(d))?.type, "bar");
  const additive = [
    { dept: "A", value: 10, sum_air: 6, sum_hotel: 4 },
    { dept: "B", value: 8, sum_air: 3, sum_hotel: 5 },
    { dept: "C", value: 5, sum_air: 2, sum_hotel: 3 },
  ];
  assert.equal(inferChartSpec(additive)?.type, "stacked");
  const loose = additive.map((r) => ({ ...r, value: r.value + 3 }));
  assert.equal(inferChartSpec(loose)?.type, "bar");
});

// ---------------------------------------------------------------------------
// Answer tables
// ---------------------------------------------------------------------------

test("answer cells parse as written", () => {
  assert.equal(parseCellNumber("$97.524M").value, 97_524_000);
  assert.equal(parseCellNumber("$3,747,243.03").value, 3_747_243.03);
  assert.equal(parseCellNumber("**$1.2 billion**").value, 1.2e9);
  assert.deepEqual(parseCellNumber("6.62%"), { value: 6.62, unit: "percent", scaled: false });
  assert.equal(parseCellNumber("(570)").value, -570);
  assert.equal(parseCellNumber("—").value, null);
  assert.equal(parseCellNumber("National Defence").value, null);
});

test("an answer table with a ($000) header charts in dollars", () => {
  const [t] = parseMarkdownTables(answerText("provincial-web"));
  const d = answerTableDataset(t, 0, { title: "Estimates" });
  assert.ok(d);
  const ctx = chartContext(d);
  const spec = inferChartSpec(d.rows, ctx);
  assert.ok(spec);
  const model = buildChartModel(d.rows, spec, { valueColumn: "c1" }, ctx);
  const office = model.categories.findIndex((c) => c.label === "Minister’s Office");
  assert.equal(model.series[0].values[office], 1_281_000);
  assert.equal(model.unit, "cad");
});
