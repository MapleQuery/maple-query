/**
 * The structured results behind one answer, as datasets a chart can draw.
 *
 * A research turn usually reads more than one thing: a facts query
 * grouped by department, the same table grouped by fiscal year, a
 * StatCan series. Each arrives as its own `source_data` frame (or a
 * `run_sql` result), carrying the rows the tool returned *and* what the
 * tool knew about them: the publisher's title and URL, the period
 * covered, when it was last updated, and caveats such as "2026-27 is in
 * progress". That second half is what lets a chart carry its own
 * citation and coverage note instead of a bare picture of numbers.
 *
 * Nothing here computes a value. Rows pass through as the tool returned
 * them; the only reshaping is StatCan's long `series, period, value`
 * format pivoted to one column per series, which moves numbers without
 * changing any.
 */

import type { Unit } from "./number-format";
import { formatPeriod, formatRange } from "./number-format";

export interface DatasetCoverage {
  periodStart?: string;
  periodEnd?: string;
  /** Date the publisher last updated the source, as the tool read it. */
  asOf?: string;
  /** False when the tool read only part of what matched. */
  complete?: boolean;
  capHit?: boolean;
  rowsSeen?: number;
  rowsTotal?: number;
}

export interface ResultDataset {
  /** Stable within its block: `<source>:<table>:<n>`. */
  id: string;
  /** "facts" | "statcan" | "curated" | "open.canada.ca" | "sql" | … */
  source: string;
  tableId?: string;
  /** The publisher's name for the table. */
  title: string;
  /** What slice of it these rows are: "by department, 2023–24". */
  label: string;
  url?: string;
  rows: Record<string, unknown>[];
  /** Units the source states for a column; anything absent is inferred
   * from the column name and left unitless when unclear. */
  units?: Record<string, Unit>;
  /** Plain names for generic columns ("value" → "Contract value"). */
  labels?: Record<string, string>;
  coverage?: DatasetCoverage;
  /** The tool's own caveats, verbatim. */
  notes?: string[];
  /** Category values the source marks as incomplete or provisional:
   * `{ "2026-27": "in progress", "2025": "preliminary" }`. */
  flags?: Record<string, string>;
  /** Display names for coded category values (`S` → "Services"). */
  categoryNames?: Record<string, string>;
  /**
   * The column the tool ranked these rows by, largest first, when it
   * said so (`sort: "value"`, `"operational_activities_kdollars desc"`).
   * A ranking chart is honest only of rows that were ranked by the
   * number it draws: the first five of 77 departments *alphabetically*
   * are not "the top five" of anything.
   */
  rankedBy?: string;
  /** Every group the query matched is here (no limit cut, no cap). */
  allGroups?: boolean;
}

/** A `source_data` frame, from the live stream or a stored chat card. */
export interface SourceFrame {
  source: string;
  tableId: string;
  title: string;
  url: string;
  request?: Record<string, unknown>;
  rows: Record<string, unknown>[];
  /** The `tool_result` coverage block for the same call, when seen. */
  coverage?: Record<string, unknown> | null;
}

/** A `run_sql` result. */
export interface SqlFrame {
  sql: string;
  rows: Record<string, unknown>[];
  title?: string;
}

// ---------------------------------------------------------------------------
// StatCan pivot
// ---------------------------------------------------------------------------

/**
 * Long StatCan rows (`series, period, value, …`) as one row per period
 * with a column per series — the shape a chart and a reader both want.
 * Series labels lose the segments every series shares ("Canada; " on
 * each of five product groups) so the columns read as what differs. A
 * single series keeps its most specific segment as its name.
 */
export function pivotSourceRows(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  return pivotStatcan(rows).rows;
}

export function pivotStatcan(rows: Record<string, unknown>[]): {
  rows: Record<string, unknown>[];
  series: { column: string; label: string; unit?: string }[];
  flags: Record<string, string>;
} {
  if (rows.length === 0) return { rows, series: [], flags: {} };
  const labels = Array.from(new Set(rows.map((r) => String(r.series ?? ""))));
  const short = shortenLabels(labels);
  const byPeriod = new Map<string, Record<string, unknown>>();
  const flags: Record<string, string> = {};
  const units = new Map<string, string>();
  for (const r of rows) {
    const period = String(r.period ?? "");
    const row = byPeriod.get(period) ?? { period };
    const col = short.get(String(r.series ?? "")) ?? "value";
    row[col] = r.value;
    if (typeof r.unit === "string" && r.unit) units.set(col, r.unit);
    // StatCan status symbols ("preliminary", "revised") ride on the
    // point. A provisional value is still the published value; the
    // flag only travels so the chart can mark it.
    if (typeof r.flag === "string" && r.flag) flags[period] = r.flag;
    byPeriod.set(period, row);
  }
  return {
    rows: Array.from(byPeriod.values()),
    series: labels.map((l) => {
      const column = short.get(l) ?? "value";
      return { column, label: l, unit: units.get(column) };
    }),
    flags,
  };
}

function shortenLabels(labels: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (labels.length === 1) {
    out.set(labels[0], "value");
    return out;
  }
  const parts = labels.map((l) => l.split("; "));
  const width = Math.min(...parts.map((p) => p.length));
  const shared = new Set<number>();
  for (let i = 0; i < width; i++) {
    if (parts.every((p) => p[i] === parts[0][i])) shared.add(i);
  }
  labels.forEach((label, j) => {
    const kept = parts[j].filter((_, i) => !shared.has(i));
    out.set(label, kept.join("; ") || label);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Frames → datasets
// ---------------------------------------------------------------------------

/** What `value` means in each `query_federal_spending` table. */
const FACTS_VALUE_LABEL: Record<string, string> = {
  contracts: "Contract value",
  grants: "Agreement value",
  travel: "Travel expenses",
  hospitality: "Hospitality expenses",
};

const GROUP_WORDS: Record<string, string> = {
  department: "department",
  department_name: "department",
  owner_org: "department",
  fiscal_year: "fiscal year",
  vendor_name: "vendor",
  recipient_legal_name: "recipient",
  recipient_province: "province",
  province: "province",
  commodity_type: "commodity type",
  name: "name",
  title_en: "title",
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function coverageFrom(raw: unknown): DatasetCoverage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const out: DatasetCoverage = {
    periodStart: str(c.period_start),
    periodEnd: str(c.period_end),
    asOf: str(c.as_of),
    complete: typeof c.complete === "boolean" ? c.complete : undefined,
    capHit: typeof c.cap_hit === "boolean" ? c.cap_hit : undefined,
    rowsSeen: typeof c.rows_seen === "number" ? c.rows_seen : undefined,
    rowsTotal: typeof c.rows_total === "number" ? c.rows_total : undefined,
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

function notesFrom(request: Record<string, unknown>, coverage: unknown): string[] {
  const notes = Array.isArray(request.notes)
    ? request.notes.filter((n): n is string => typeof n === "string" && !!n.trim())
    : [];
  if (notes.length === 0 && coverage && typeof coverage === "object") {
    const note = str((coverage as Record<string, unknown>).note);
    if (note) notes.push(...note.split("; ").filter(Boolean));
  }
  return notes;
}

/** Periods a note says are still filling in: "2026-27 is in progress". */
function flaggedPeriods(notes: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of notes) {
    const m = /^(\d{4}-\d{2}|\d{4})\s+is in progress/i.exec(n);
    if (m) out[m[1]] = "in progress";
    const filling = /^(\d{4}-\d{2}|\d{4})\s+is far below.*filling in/i.exec(n);
    if (filling && !out[filling[1]]) out[filling[1]] = "may still be filling in";
  }
  return out;
}

function sliceLabel(f: SourceFrame, request: Record<string, unknown>): string {
  const parts: string[] = [];
  // Filters the tool applied ("title_en: Prime Minister") say whose
  // numbers these are, which the table title alone does not.
  const filters = request.filters && typeof request.filters === "object" ? (request.filters as Record<string, unknown>) : {};
  for (const v of Object.values(filters)) {
    if (typeof v === "string" && v.trim() && v.length <= 60) parts.push(v.trim());
  }
  const groupBy = Array.isArray(request.group_by) ? request.group_by.map(String) : [];
  if (groupBy.length > 0) {
    parts.push(`by ${groupBy.map((g) => GROUP_WORDS[g] ?? g.replace(/_/g, " ")).join(" and ")}`);
  } else if (f.source === "facts") {
    parts.push("largest records");
  }
  const text = str(request.text);
  if (text) parts.push(`matching “${text}”`);
  const fy = str(request.fiscal_year);
  if (fy) parts.push(formatPeriod(fy));
  return parts.join(", ");
}

function inProgressFlags(rows: Record<string, unknown>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    if (r.in_progress === true) {
      const period = str(r.fiscal_year) ?? str(r.period) ?? str(r.year);
      if (period) out[period] = "in progress";
    }
  }
  return out;
}

function datasetFromSource(f: SourceFrame, n: number): ResultDataset | null {
  if (!f.rows || f.rows.length === 0) return null;
  const request = (f.request ?? {}) as Record<string, unknown>;
  const coverageRaw = f.coverage ?? request.coverage;
  const notes = notesFrom(request, coverageRaw);
  const base = {
    id: `${f.source}:${f.tableId}:${n}`,
    source: f.source,
    tableId: f.tableId,
    title: f.title || f.tableId,
    url: f.url || undefined,
    coverage: coverageFrom(coverageRaw),
    notes: notes.length > 0 ? notes : undefined,
  };

  if (f.source === "statcan") {
    const pivot = pivotStatcan(f.rows);
    const units: Record<string, Unit> = {};
    const labels: Record<string, string> = {};
    for (const s of pivot.series) {
      const unit = statcanUnit(s.unit, s.label);
      if (unit) units[s.column] = unit;
      // The one-series case is stored as "value"; its full StatCan
      // label is what it is called.
      labels[s.column] = s.column === "value" ? humanSeriesTitle(s.label, f.title) : s.column;
    }
    return {
      ...base,
      label:
        pivot.series.length === 1
          ? pivot.series[0].label
          : `${pivot.series.length} series`,
      rows: pivot.rows,
      units,
      labels,
      flags: Object.keys(pivot.flags).length > 0 ? pivot.flags : undefined,
    };
  }

  const units: Record<string, Unit> = {};
  const labels: Record<string, string> = {};
  let categoryNames: Record<string, string> | undefined;
  const columns = Object.keys(f.rows[0] ?? {});
  if (f.source === "facts") {
    const table = str(request.table) ?? f.tableId.replace(/^facts\./, "");
    for (const c of columns) {
      if (c === "value" || /^sum_/.test(c) || /_value$|^amount|^total$/.test(c)) units[c] = "cad";
      if (c === "count") units[c] = "count";
    }
    if (columns.includes("value")) labels.value = FACTS_VALUE_LABEL[table] ?? "Value";
    if (columns.includes("department_name")) labels.department_name = "Department";
    if (columns.includes("count")) labels.count = "Number of records";
    if (columns.includes("commodity_type")) {
      labels.commodity_type = "Commodity type";
      categoryNames = COMMODITY_TYPES;
    }
  }
  if (f.source === "curated") {
    for (const c of columns) if (/_cad$/.test(c)) units[c] = "cad";
    if (columns.includes("amount_cad")) labels.amount_cad = "Amount";
  }
  // How the rows were chosen, so a ranking is drawn only from a ranking.
  const sortSpec = /^([A-Za-z0-9_]+)(?:\s+(asc|desc))?$/i.exec(str(request.sort) ?? "");
  let rankedBy: string | undefined;
  if (sortSpec && (sortSpec[2] ?? "desc").toLowerCase() === "desc") {
    rankedBy = [sortSpec[1], `sum_${sortSpec[1]}`].find((c) => columns.includes(c));
  }
  const groupBy = Array.isArray(request.group_by) && request.group_by.length > 0;
  const limit = typeof request.limit === "number" ? request.limit : undefined;
  const cov = coverageFrom(coverageRaw);
  const allGroups =
    groupBy &&
    cov?.complete === true &&
    !cov.capHit &&
    !notes.some((n) => /showing \d+ of the groups/i.test(n)) &&
    (limit === undefined || f.rows.length < limit);
  const periodFlags = flaggedPeriods(notes);
  const flags = { ...periodFlags, ...inProgressFlags(f.rows) };
  // A caveat that became a flag is said once, by the chart's footnote.
  const remaining = notes.filter((n) => !Object.keys(periodFlags).some((p) => n.startsWith(`${p} is `)));
  return {
    ...base,
    notes: remaining.length > 0 ? remaining : undefined,
    label: sliceLabel(f, request),
    rows: f.rows,
    units: Object.keys(units).length > 0 ? units : undefined,
    labels: Object.keys(labels).length > 0 ? labels : undefined,
    flags: Object.keys(flags).length > 0 ? flags : undefined,
    categoryNames,
    rankedBy,
    allGroups,
  };
}

/** The contracts table's commodity codes, as the TBS data dictionary
 * names them. Display names only: the code stays in the rows. */
const COMMODITY_TYPES: Record<string, string> = {
  S: "Services",
  G: "Goods",
  C: "Construction",
};

function statcanUnit(unit: string | undefined, label: string): Unit | undefined {
  const u = (unit ?? "").toLowerCase();
  if (/percent|%/.test(u)) return "percent";
  if (/dollar/.test(u)) return "cad";
  if (u) return "number";
  // StatCan does not always send the unit with the data. A rate is a
  // percentage in every StatCan labour and price table; anything else
  // stays unitless rather than guessed.
  if (/\b(rate|percentage|per cent|percent)\b/i.test(label)) return "percent";
  return undefined;
}

/**
 * "Canada; Unemployment rate; Total, all population centres…; Total -
 * Gender; 15 years and over" → "Canada · Unemployment rate · 15 years
 * and over": the "Total…" members say what was *not* filtered, which a
 * chart title does not need.
 */
const GEOGRAPHIES = new Set([
  "Canada",
  "Canada (excluding territories)",
  "Newfoundland and Labrador",
  "Prince Edward Island",
  "Nova Scotia",
  "New Brunswick",
  "Quebec",
  "Ontario",
  "Manitoba",
  "Saskatchewan",
  "Alberta",
  "British Columbia",
  "Yukon",
  "Northwest Territories",
  "Nunavut",
]);

function isGeography(member: string): boolean {
  if (GEOGRAPHIES.has(member)) return true;
  // Census metropolitan areas: "Toronto, Ontario", "Ottawa-Gatineau, Ontario/Quebec".
  const province = member.split(", ").at(-1) ?? "";
  return member.includes(", ") && province.split("/").every((p) => GEOGRAPHIES.has(p.trim()));
}

/** "15 years and over" → "age 15+"; "25 to 54 years" → "age 25–54". */
function ageWords(member: string): string | null {
  const over = /^(\d+) years and (?:over|older)$/i.exec(member);
  if (over) return `age ${over[1]}+`;
  const range = /^(\d+) to (\d+) years$/i.exec(member);
  if (range) return `age ${range[1]}–${range[2]}`;
  return null;
}

/**
 * A StatCan series named the way a person would: measure first, then
 * qualifiers, then geography. The coordinate's members come as
 * "Canada; Food" or "Canada; Unemployment rate; Total, all …; 15 years
 * and over"; the table's own name says how to read the measure (CPI
 * members are prices, government-function members are spending).
 *
 *   "Canada; Food" (CPI)                              → "Food prices (CPI), Canada"
 *   "Ontario; Provincial and territorial…; Health"    → "Ontario health spending"
 *   "Canada; Unemployment rate; …; 15 years and over" → "Unemployment rate, age 15+, Canada"
 *
 * Words only: nothing here touches a value. The full table name stays
 * in the source line.
 */
export function humanSeriesTitle(label: string, tableTitle = ""): string {
  const members = label
    .split("; ")
    .map((m) => m.trim())
    .filter((m) => m && !/^total\b/i.test(m));
  const geo = members.find(isGeography);
  let rest = members.filter((m) => m !== geo);
  const table = tableTitle.toLowerCase();
  const qualifiers: string[] = [];
  rest = rest.filter((m) => {
    const age = ageWords(m);
    if (age) qualifiers.push(age);
    return !age;
  });

  if (/functions of government/.test(table)) {
    // The government component ("Provincial and territorial
    // governments") is who spends; the function is what on.
    const fn = rest.filter((m) => !/government/i.test(m));
    const what = (fn.at(-1) ?? "government").toLowerCase();
    return capitalizeFirst([`${geo ? `${geo} ` : ""}${what} spending`, ...qualifiers].join(", "));
  }
  let measure = rest[0] ?? "";
  const more = rest.slice(1);
  if (/consumer price index/.test(table)) {
    measure = /^all-items$/i.test(measure) || !measure ? "Consumer prices (CPI)" : `${measure} prices (CPI)`;
  }
  const parts = [measure, ...more, ...qualifiers, geo].filter((p): p is string => Boolean(p));
  return capitalizeFirst(parts.join(", ")) || seriesTitle(label);
}

function capitalizeFirst(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

export function seriesTitle(label: string): string {
  const parts = label.split("; ").filter((p) => !/^total\b/i.test(p.trim()));
  return (parts.length > 0 ? parts : label.split("; ")).join(" · ");
}

/** Two frames that describe the same call and rows (a tool that emits twice). */
function frameKey(f: SourceFrame): string {
  const { spot_checks: _s, ...req } = (f.request ?? {}) as Record<string, unknown>;
  void _s;
  return `${f.source}|${f.tableId}|${JSON.stringify(req)}|${f.rows.length}|${JSON.stringify(f.rows[0] ?? {})}`;
}

/**
 * Every structured result of a turn, deduplicated, in the order the
 * tools ran. SQL results come after live sources only because that is
 * the order the frames are passed in; nothing is reordered here.
 */
export function datasetsFromFrames(
  sources: SourceFrame[],
  sql: SqlFrame[] = [],
): ResultDataset[] {
  const out: ResultDataset[] = [];
  const seen = new Set<string>();
  sources.forEach((f) => {
    const key = frameKey(f);
    if (seen.has(key)) return;
    seen.add(key);
    const d = datasetFromSource(f, out.length);
    if (d) out.push(d);
  });
  sql.forEach((s) => {
    if (!s.rows.length) return;
    out.push({
      id: `sql:${out.length}`,
      source: "sql",
      title: s.title ?? "Query result",
      label: "",
      rows: s.rows,
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Citation
// ---------------------------------------------------------------------------

const PUBLISHER: Record<string, string> = {
  statcan: "Statistics Canada",
  facts: "open.canada.ca",
  "open.canada.ca": "open.canada.ca",
  parliament: "openparliament.ca",
  curated: "Government records",
  sql: "MapleQuery warehouse",
};

/** "Statistics Canada, Employment and unemployment rate, annual (table 14-10-0375-01)". */
export function datasetCitation(d: ResultDataset): string {
  const publisher = PUBLISHER[d.source] ?? d.source;
  const title = d.title.replace(/\s*\(\d{2}-\d{2}-\d{4}-\d{2}\)\s*$/, "");
  if (d.source === "statcan" && d.tableId) return `${publisher}, ${title} (table ${d.tableId})`;
  if (d.source === "curated") return title;
  // A table read out of the answer: the figures are the answer's, the
  // provenance is whatever the answer cites.
  if (d.source === "answer") return `${title} (figures as printed in the answer)`;
  return `${publisher}, ${title}`;
}

/** "2015 to 2024 · updated 2026-01-09 · partial: …". Empty when nothing is known. */
export function coverageNote(d: ResultDataset): string {
  const c = d.coverage;
  const parts: string[] = [];
  if (c) {
    const range = formatRange(c.periodStart, c.periodEnd);
    if (range) parts.push(range);
    if (c.asOf) parts.push(`updated ${c.asOf}`);
    if (c.complete === false || c.capHit) {
      parts.push(
        c.rowsSeen !== undefined && c.rowsTotal !== undefined
          ? `partial: read ${c.rowsSeen.toLocaleString("en-CA")} of ${c.rowsTotal.toLocaleString("en-CA")} rows`
          : "partial data",
      );
    }
  }
  return parts.join(" · ");
}
