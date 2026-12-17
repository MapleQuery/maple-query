/**
 * Numbers and period labels as a chart prints them.
 *
 * Hand-rolled rather than `Intl.NumberFormat({ notation: "compact" })`
 * so the same value always renders the same string in every browser and
 * in every export: the PDF has to match the screen character for
 * character. Nothing here changes a value; it only decides how to write
 * it.
 */

/** What a number measures, as far as formatting is concerned. */
export type Unit = "cad" | "percent" | "count" | "number";

const SCALES: [number, string][] = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/**
 * Compact form: `$1.2B`, `$703.2M`, `$4,938`, `6.3%`, `37.6K`.
 *
 * Dollars under ten thousand are written in full (a $4,938 travel claim
 * should not read "$4.9K"); counts and plain numbers abbreviate from a
 * thousand. Percentages are never scaled.
 */
export function formatValue(value: number, unit: Unit = "number"): string {
  if (!Number.isFinite(value)) return "";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (unit === "percent") {
    const digits = abs >= 100 || Number.isInteger(abs) ? 0 : 1;
    return `${sign}${abs.toFixed(digits)}%`;
  }
  const prefix = unit === "cad" ? "$" : "";
  const floor = unit === "cad" ? 1e4 : 1e3;
  if (abs >= floor) {
    for (const [divisor, suffix] of SCALES) {
      if (abs >= divisor) {
        const n = abs / divisor;
        const digits = n >= 100 ? 0 : 1;
        // Fixed decimals ("$8.0B" beside "$4.3B"), so a column of labels
        // reads at one precision.
        return `${sign}${prefix}${n.toFixed(digits)}${suffix}`;
      }
    }
  }
  if (unit === "cad") {
    const whole = abs >= 100 || Number.isInteger(abs);
    return `${sign}$${abs.toLocaleString("en-CA", {
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: whole ? 0 : 2,
    })}`;
  }
  if (Number.isInteger(abs)) return `${sign}${abs.toLocaleString("en-CA")}`;
  return `${sign}${trimZeros(abs.toFixed(abs < 10 ? 2 : 1))}`;
}

/** Full precision for tooltips and CSV-adjacent text: `$703,193,237.16`. */
export function formatExact(value: number, unit: Unit = "number"): string {
  if (!Number.isFinite(value)) return "";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (unit === "percent") return `${sign}${abs.toLocaleString("en-CA", { maximumFractionDigits: 2 })}%`;
  if (unit === "cad") {
    return `${sign}$${abs.toLocaleString("en-CA", {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `${sign}${abs.toLocaleString("en-CA", { maximumFractionDigits: 4 })}`;
}

/**
 * An axis's tick labels on one shared scale, so an axis never reads
 * `$10M` above `$5.0M` or mixes `$900K` with `$1.2M`.
 */
export function formatTicks(values: number[], unit: Unit = "number"): string[] {
  if (unit === "percent") {
    const digits = values.every((v) => Number.isInteger(Math.round(v * 1000) / 1000)) ? 0 : 1;
    return values.map((v) => (v === 0 ? "0" : `${v.toFixed(digits)}%`));
  }
  const prefix = unit === "cad" ? "$" : "";
  const peak = Math.max(0, ...values.map(Math.abs));
  const [divisor, suffix] = SCALES.find(([d]) => peak >= d) ?? [1, ""];
  const scaled = values.map((v) => v / divisor);
  const digits = scaled.every((n) => Math.abs(n - Math.round(n)) < 1e-9)
    ? 0
    : scaled.every((n) => Math.abs(n * 10 - Math.round(n * 10)) < 1e-9)
      ? 1
      : 2;
  return values.map((v) => {
    if (v === 0) return prefix ? `${prefix}0` : "0";
    const n = Math.abs(v / divisor);
    const body = divisor === 1 ? n.toLocaleString("en-CA", { minimumFractionDigits: digits, maximumFractionDigits: digits }) : n.toFixed(digits);
    return `${v < 0 ? "-" : ""}${prefix}${body}${suffix}`;
  });
}

/**
 * Evenly spaced round ticks covering [min, max], about `target` of them.
 * Steps come from 1 / 2 / 2.5 / 5 × 10ⁿ, the ones people count in.
 */
export function niceTicks(min: number, max: number, target = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (min === max) {
    if (min === 0) return [0, 1];
    const pad = Math.abs(min) * 0.1;
    return niceTicks(min - pad, max + pad, target);
  }
  const span = max - min;
  const raw = span / Math.max(1, target - 1);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ??
    10 * magnitude;
  const start = Math.floor(min / step + 1e-9) * step;
  const end = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step / 2; v += step) {
    // Snap away floating-point dust (0.30000000000000004).
    ticks.push(Number(v.toPrecision(12)));
  }
  return ticks;
}

const FISCAL_RE = /^(\d{4})\s*[-–/]\s*(\d{2}|\d{4})$/;

/**
 * Period labels as Canadian government documents write them: fiscal
 * years with an en dash and a two-digit end year (`2024–25`), calendar
 * years and ISO months as they are.
 */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatPeriod(label: string): string {
  const s = label.trim();
  const m = FISCAL_RE.exec(s);
  // "2024-01" is January 2024, not a fiscal year "2024–01".
  if (m && m[2].length === 2 && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[2]) !== (Number(m[1]) + 1) % 100) {
    return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  }
  if (m) {
    const start = Number(m[1]);
    const endRaw = m[2];
    const end = endRaw.length === 4 ? Number(endRaw) : Number(String(start).slice(0, 2) + endRaw);
    // "2015-2024" is a range of years, not a fiscal year.
    if (end === start + 1) return `${m[1]}–${String(end).slice(2)}`;
    return `${m[1]}–${endRaw}`;
  }
  return s;
}

/** "2015" + "2024" → "2015–2024"; equal ends → one. */
export function formatRange(start?: string | null, end?: string | null): string {
  const a = start ? formatPeriod(start) : "";
  const b = end ? formatPeriod(end) : "";
  if (a && b && a !== b) return `${a} to ${b}`;
  return a || b;
}

/**
 * How a chart writes its numbers, as the editor's "Number format" picks:
 * `auto` is `formatValue`; `compact` abbreviates every value (`$4.9K`);
 * `full` writes every digit (`$3,747,243`); `percent` reads the values as
 * percentages. Only the writing changes, never the value.
 */
export type NumberFormat = "auto" | "compact" | "full" | "percent";

export function formatAs(value: number, unit: Unit, format: NumberFormat = "auto"): string {
  if (!Number.isFinite(value)) return "";
  if (format === "percent") return formatValue(value, "percent");
  if (format === "full") {
    if (unit === "percent") return formatExact(value, unit);
    const sign = value < 0 ? "-" : "";
    const abs = Math.abs(value);
    const body = abs.toLocaleString("en-CA", { maximumFractionDigits: abs < 100 && !Number.isInteger(abs) ? 2 : 0 });
    return `${sign}${unit === "cad" ? "$" : ""}${body}`;
  }
  if (format === "compact" && unit !== "percent") {
    const sign = value < 0 ? "-" : "";
    const abs = Math.abs(value);
    const hit = SCALES.find(([d]) => abs >= d);
    if (hit) {
      const n = abs / hit[0];
      return `${sign}${unit === "cad" ? "$" : ""}${n.toFixed(n >= 100 ? 0 : 1)}${hit[1]}`;
    }
  }
  return formatValue(value, unit);
}

export function formatTicksAs(values: number[], unit: Unit, format: NumberFormat = "auto"): string[] {
  if (format === "percent") return formatTicks(values, "percent");
  if (format === "full") return values.map((v) => formatAs(v, unit, "full"));
  return formatTicks(values, unit);
}

/**
 * One way of writing every value in a set, so a chart never prints
 * "10.9" beside "9.74" or "3%" beside "2.9%": plain numbers and
 * percentages share one count of decimals. Dollars and anything
 * abbreviated keep `formatAs`, which already holds one precision per
 * suffix.
 */
export function valueFormatter(values: number[], unit: Unit, format: NumberFormat = "auto"): (v: number) => string {
  const u: Unit = format === "percent" ? "percent" : unit;
  if (format !== "auto" && format !== "percent") return (v) => formatAs(v, unit, format);
  const finite = values.filter((v) => Number.isFinite(v));
  const fixed = (digits: number, suffix: string) => (v: number) => {
    if (!Number.isFinite(v)) return "";
    const body = Math.abs(v).toLocaleString("en-CA", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return `${v < 0 && Number(Math.abs(v).toFixed(digits)) !== 0 ? "-" : ""}${body}${suffix}`;
  };
  if (u === "percent") {
    const whole = finite.every((v) => Math.abs(v) >= 100 || Math.abs(Math.round(v * 10) / 10 - Math.round(v)) < 1e-9);
    return fixed(whole ? 0 : 1, "%");
  }
  if (u === "number" && finite.length > 0 && finite.every((v) => Math.abs(v) < 1e3)) {
    if (finite.every((v) => Number.isInteger(v))) return (v) => formatValue(v, u);
    return fixed(finite.some((v) => Math.abs(v) >= 10) ? 1 : 2, "");
  }
  return (v) => formatAs(v, unit, format);
}
