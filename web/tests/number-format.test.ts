import { test } from "node:test";
import assert from "node:assert/strict";
import { formatExact, formatPeriod, formatRange, formatTicks, formatValue, niceTicks } from "../lib/number-format";

test("dollars: compact from $10K (three significant figures), in full below", () => {
  assert.equal(formatValue(703_193_237.16, "cad"), "$703M");
  assert.equal(formatValue(42_718_000, "cad"), "$42.7M");
  assert.equal(formatValue(18_701_227_449, "cad"), "$18.7B");
  assert.equal(formatValue(4938.2, "cad"), "$4,938");
  assert.equal(formatValue(-2_500_000, "cad"), "-$2.5M");
});

test("percent is never scaled; counts abbreviate", () => {
  assert.equal(formatValue(6.3, "percent"), "6.3%");
  assert.equal(formatValue(37_600, "count"), "37.6K");
  assert.equal(formatValue(12, "count"), "12");
});

test("exact form keeps every cent", () => {
  assert.equal(formatExact(703_193_237.16, "cad"), "$703,193,237.16");
});

test("ticks share one scale on an axis", () => {
  const ticks = formatTicks([0, 500_000_000, 1_000_000_000, 1_500_000_000], "cad");
  assert.deepEqual(ticks, ["$0", "$0.5B", "$1.0B", "$1.5B"]);
});

test("nice ticks land on 1/2/2.5/5 steps and cover the range", () => {
  const t = niceTicks(0, 703, 5);
  assert.equal(t[0], 0);
  assert.ok(t[t.length - 1] >= 703);
  const step = t[1] - t[0];
  assert.ok([1, 2, 2.5, 5].some((s) => Math.abs(step / 10 ** Math.floor(Math.log10(step)) - s) < 1e-9));
});

test("fiscal years take an en dash; calendar ranges stay ranges", () => {
  assert.equal(formatPeriod("2024-25"), "2024–25");
  assert.equal(formatPeriod("2024-2025"), "2024–25");
  assert.equal(formatPeriod("2015"), "2015");
  assert.equal(formatRange("2015", "2024"), "2015 to 2024");
  assert.equal(formatRange("2024", "2024"), "2024");
});
