/**
 * Whether a table the answer printed can be checked against a tool's
 * rows as a *change* in them: a CPI answer prints year-over-year
 * inflation, the tool returned the index it was worked out from.
 *
 * `matchAnswerTable` (chart-plan) only recognises tables that copy the
 * tool's numbers. A table of rates derived from an index matches nothing
 * there, so the planner used to fall back to charting the raw index:
 * 153 → 169 under a question about inflation. Here each printed rate is
 * recomputed from the tool's own rows; when they agree to the precision
 * printed, the answer's table is what the question asked for, and it is
 * known to be faithful to the source.
 */

import { parseCellNumber, plainCell, tableColumns, type AnswerTable } from "./answer-tables";
import { cellText, profileFields, temporalKey } from "./fields";
import { columnUnit, scaledNumber, type ChartContext } from "./chart";
import type { ResultDataset } from "./datasets";

export interface DerivedMatch {
  dataset: ResultDataset;
  valueColumn: string;
  /** Periods back: 12 for year over year on months, 1 for period over period. */
  lag: number;
  /** "year-over-year" / "period-over-period". */
  change: string;
}

const MONTH_KEY = /^\d{4}-\d{2}$/;

function periodKey(label: string): string {
  return plainCell(label).replace(/[\u2010-\u2015]/g, "-").trim();
}

/**
 * The tool result whose percentage change the table prints, if any.
 * Needs at least three rows, nine in ten agreeing to within the
 * table's own rounding.
 */
export function matchDerivedTable(
  table: AnswerTable,
  datasets: ResultDataset[],
  contextOf: (d: ResultDataset) => ChartContext | undefined,
): DerivedMatch | null {
  const cols = tableColumns(table);
  const labelIdx = cols.findIndex((c) => !c.numeric);
  if (labelIdx < 0 || table.rows.length < 3) return null;
  const labels = table.rows.map((r) => periodKey(r[labelIdx] ?? ""));
  if (!labels.every((l) => temporalKey(l) !== null)) return null;
  const valueIdx = cols.findIndex((c) => c.numeric && !c.ordinal && c.unit === "percent");
  if (valueIdx < 0) return null;
  const printed = table.rows.map((r) => parseCellNumber(r[valueIdx] ?? "").value);
  const decimals = Math.max(
    0,
    ...table.rows.map((r) => {
      const m = /\.(\d+)/.exec(plainCell(r[valueIdx] ?? ""));
      return m ? m[1].length : 0;
    }),
  );
  const tolerance = 0.5 * 10 ** -decimals + 1e-6;
  const monthly = labels.every((l) => MONTH_KEY.test(l));

  for (const d of [...datasets].reverse()) {
    if (d.source === "answer") continue;
    const ctx = contextOf(d);
    const fields = profileFields(d.rows);
    const time = fields.find((f) => f.kind === "time");
    if (!time) continue;
    const order = d.rows
      .map((r) => ({ key: periodKey(cellText(r[time.name])), row: r }))
      .filter((x) => temporalKey(x.key) !== null)
      .sort((a, b) => (temporalKey(a.key) as number) - (temporalKey(b.key) as number));
    const index = new Map(order.map((x, i) => [x.key, i]));
    for (const m of fields.filter((f) => f.kind === "measure")) {
      if (columnUnit(m.name, ctx) === "percent") continue;
      for (const lag of monthly ? [12, 1] : [1]) {
        let agree = 0;
        let checked = 0;
        labels.forEach((l, i) => {
          const at = index.get(l);
          const want = printed[i];
          if (at === undefined || at - lag < 0 || want === null) return;
          const now = scaledNumber(order[at].row, m.name, ctx);
          const then = scaledNumber(order[at - lag].row, m.name, ctx);
          if (now === null || then === null || then === 0) return;
          checked += 1;
          if (Math.abs(((now / then) - 1) * 100 - want) <= tolerance) agree += 1;
        });
        if (checked >= 3 && checked >= labels.length * 0.9 && agree >= checked * 0.9) {
          return {
            dataset: d,
            valueColumn: m.name,
            lag,
            change: monthly && lag === 12 ? "year-over-year" : "period-over-period",
          };
        }
      }
    }
  }
  return null;
}
