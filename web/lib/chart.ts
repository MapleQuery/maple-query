/**
 * Result rows → a chart, as pure functions of the data.
 *
 * Three stages, each a plain function so the screen, the per-chart PNG /
 * SVG / CSV downloads and the PDF / Word exports all go through the same
 * code and cannot disagree:
 *
 *   1. **Spec** (`inferChartSpec` / `resolveChartSpec`): which column is
 *      the category, which numbers are drawn, how rows combine, and the
 *      form. Inferred from the rows — the loop already paid for a model
 *      call to produce them, so the shape is worked out here,
 *      deterministically and for free — with any stored override laid
 *      over it.
 *   2. **Model** (`buildChartModel`): grouped, combined, sorted and
 *      capped values, plus everything the drawing needs to be honest
 *      about (rows dropped, groups not shown, periods still in progress).
 *   3. **Render** (`renderChartSvg`): a standalone SVG *string* — no
 *      external font, no stylesheet, no script — so it can be mounted on
 *      screen, saved, and rasterised for the documents. A chart that only
 *      existed as mounted React would exist on screen and nowhere else.
 *
 * Numbers are never re-computed into something new. Grouping adds rows
 * that share a category (the reader's "by department"), which is the one
 * combination a chart of records needs; every other value is drawn as
 * the tool returned it.
 */

import {
  cellText,
  cellValue,
  derivedKey,
  englishPart,
  isNoiseField,
  latestAmendments,
  fieldLabel,
  columnMagnitude,
  parseDerived,
  profileFields,
  temporalKey,
  toNumber,
  type FieldProfile,
} from "./fields";
import { CHART_THEME, seriesColor, type PaletteName } from "./chart-theme";
import {
  formatExact,
  formatPeriod,
  formatTicksAs,
  niceTicks,
  valueFormatter,
  type NumberFormat,
  type Unit,
} from "./number-format";

export { toNumber };

/** Bar orientation follows the category: names run down, time runs across. */
export type ChartType = "bar" | "line" | "stacked" | "table";
/** How rows that share a category combine into one bar or point. */
export type Aggregate = "sum" | "avg" | "count";
export type SortOrder = "desc" | "asc" | "alpha" | "source";
export type ChartSize = "s" | "m" | "l";

/** The value "column" of a count: the number of rows in each group. */
export const COUNT_COLUMN = "__count";

export interface ChartSpec {
  type: ChartType;
  /** A column, or a derived time bucket ("fiscal_year:agreement_start_date"). */
  categoryColumn: string;
  /** The first (or only) number drawn: a numeric column, or COUNT_COLUMN. */
  valueColumn: string;
  aggregate: Aggregate;
  /** Every number drawn, `valueColumn` first. One entry for a single
   * series; several for a multi-line or stacked chart. */
  seriesColumns: string[];
}

/**
 * What the source said about these rows, when it said anything. Comes
 * from the dataset (`lib/datasets.ts`); absent for older blocks, where
 * everything is inferred from the column names.
 */
export interface ChartContext {
  source?: string;
  units?: Record<string, Unit>;
  labels?: Record<string, string>;
  /** Category value → "in progress" / "preliminary". */
  flags?: Record<string, string>;
  /** Display names for coded category values. */
  categoryNames?: Record<string, string>;
  /** Base units per stored unit, by column: 1000 for a `_kdollars`
   * column. Applied to every number before it is drawn or exported. */
  scales?: Record<string, number>;
}

/** A short note pinned to one category (a bar, a column, a point). */
export interface ChartAnnotation {
  category: string;
  text: string;
}

/**
 * A chart block's stored preferences. Every field is optional: a block
 * nobody touched stores nothing and gets the inference, and a re-run
 * against different columns re-infers rather than pointing at a column
 * that no longer exists.
 */
export interface ChartOverrides {
  type?: ChartType;
  categoryColumn?: string;
  valueColumn?: string;
  aggregate?: Aggregate;
  /** Series hidden from a multi-series chart. Colour stays with the
   * series, so hiding one never repaints the others. */
  hiddenSeries?: string[];
  sort?: SortOrder;
  /** Groups shown; 0 means all. */
  topN?: number;
  title?: string;
  subtitle?: string;
  /** Names the numbers in default titles ("Contract value"). */
  valueLabel?: string;
  /** The caption over a value axis ("Canadian dollars"). Empty hides it. */
  axisLabel?: string;
  showValues?: boolean;
  showLegend?: boolean;
  size?: ChartSize;
  /** Bars across (default for names) or up ("columns", default for time). */
  orientation?: "horizontal" | "vertical";
  /** Only these categories, by their key in the rows. Empty or absent: all. */
  include?: string[];
  /** Categories left out, by key. */
  exclude?: string[];
  /** A time axis's first and last period kept, inclusive. */
  periodFrom?: string;
  periodTo?: string;
  numberFormat?: NumberFormat;
  /** One category drawn in red, the rest in ink. */
  highlight?: string;
  annotations?: ChartAnnotation[];
  legendPosition?: "top" | "bottom";
  /** Caption under the category axis. Empty or absent: none. */
  categoryAxisLabel?: string;
  /** Numbers drawn together, chosen by hand: lines, stacked parts or
   * side-by-side bars. Absent: the inferred series. */
  series?: string[];
  /** Only rows whose `column` holds one of `values`: one record type
   * ("travel") out of a table that mixes several (salary, travel). */
  where?: { column: string; values: string[] };
  /** Colour preset (`lib/chart-theme.ts`). Absent: the standard order. */
  palette?: PaletteName;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Bars past this stop being a comparison and start being a table. */
const MAX_BARS = 12;
const DEFAULT_TOP = 10;
/** Periods as columns or points. A period axis is never trimmed by
 * switching form: a line of 35 months stays 35 columns. Past this, the
 * chart says how many it shows and offers the rest. */
const MAX_TIME_POINTS = 120;
/** "All" on a chart of names: past this many bars it is a list. */
const MAX_ALL_BARS = 60;
/** More categories than this is a list, not something to chart. */
const MAX_CATEGORY_DISTINCT = 40;
/** Categorical slots; a seventh series is not drawn. */
export const MAX_SERIES = 6;

// ---------------------------------------------------------------------------
// Record types: rows that must not be added together
// ---------------------------------------------------------------------------

/** Columns that say what kind of record a row is. Rows of different
 * kinds (a salary beside a travel claim, kilograms beside dollars) do
 * not add up, whatever the number column says. */
const KIND_COLUMN = /^(record_type|record_kind|entry_type|expense_type|expenditure_type|transaction_type|measure|measure_type|uom|unit|units|unit_of_measure)$/i;

export interface MixedKinds {
  column: string;
  /** Distinct values, most rows first. */
  values: { value: string; rows: number }[];
}

/** The rows a chart may draw: the `where` filter applied. */
export function filterRows(rows: Record<string, unknown>[], overrides?: ChartOverrides): Record<string, unknown>[] {
  const w = overrides?.where;
  if (!w || w.values.length === 0 || !rows.some((r) => w.column in r)) return rows;
  const keep = new Set(w.values);
  return rows.filter((r) => keep.has(cellText(r[w.column])));
}

/**
 * The record types these rows mix, if they mix any, ignoring cumulative
 * rows (they are left out of sums anyway). Null when every row is the
 * same kind or the chart groups by the kind itself.
 */
export function mixedKinds(rows: Record<string, unknown>[], categoryColumn?: string): MixedKinds | null {
  const first = rows[0];
  if (!first) return null;
  const column = Object.keys(first).find((k) => KIND_COLUMN.test(k) && k !== categoryColumn);
  if (!column) return null;
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.is_cumulative === true) continue;
    const v = cellText(r[column]);
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.size < 2) return null;
  return {
    column,
    values: Array.from(counts, ([value, n]) => ({ value, rows: n })).sort((a, b) => b.rows - a.rows),
  };
}

/** "travel_annual_total" → "travel annual total". */
export function kindLabel(value: string): string {
  return value.replace(/[_-]+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Choosing what to plot
// ---------------------------------------------------------------------------

export interface ChartOption {
  key: string;
  label: string;
  /** Shown first in the picker; the rest sit under "Other columns". */
  suggested: boolean;
}

/** Names a reader groups grants, contracts and spending by. */
const PREFERRED_CATEGORIES =
  /^(owner_org_title|department_name|department|recipient_legal_name|vendor_name|prog_name_en|recipient_province|province|geo|match_basis|recipient_country|name)$/i;

function timeBucket(f: FieldProfile): string {
  // Federal money is reported by fiscal year (April to March).
  const fiscal = /agreement|contract|award|fiscal|start|expend|payment/i.test(f.name);
  return derivedKey(fiscal ? "fiscal_year" : "year", f.name);
}

function groupCount(rows: Record<string, unknown>[], key: string): number {
  const seen = new Set<string>();
  for (const r of rows) {
    const v = cellText(cellValue(r, key));
    if (v) seen.add(v);
  }
  return seen.size;
}

function isTemporalKey(rows: Record<string, unknown>[], key: string): boolean {
  if (parseDerived(key)) return true;
  const values = rows.map((r) => cellText(r[key])).filter(Boolean);
  return values.length > 0 && values.filter((v) => temporalKey(v) !== null).length / values.length >= 0.8;
}

/** One row per period: a series, not records added up by year. */
function isSeries(rows: Record<string, unknown>[], key: string): boolean {
  return isTemporalKey(rows, key) && groupCount(rows, key) === latestAmendments(rows).rows.length;
}

export function columnLabel(name: string, ctx?: ChartContext): string {
  if (name === COUNT_COLUMN) return "Number of records";
  return ctx?.labels?.[name] ?? fieldLabel(name);
}

/** "department" beside "department_name": the code is noise. */
function isCodeTwin(f: FieldProfile, names: Set<string>): boolean {
  return names.has(`${f.name}_name`) || names.has(`${f.name}_title`);
}

/** Every way the rows could be grouped, best first. */
export function categoryOptions(
  rows: Record<string, unknown>[],
  fields: FieldProfile[] = profileFields(rows),
  ctx?: ChartContext,
): ChartOption[] {
  const out: ChartOption[] = [];
  const add = (key: string, suggested: boolean) => {
    if (!out.some((o) => o.key === key)) {
      out.push({ key, label: columnLabel(key, ctx), suggested });
    }
  };
  const names = new Set(fields.map((f) => f.name));
  const usable = fields.filter((f) => !isNoiseField(f, fields) && !isCodeTwin(f, names));
  // The best-filled date first: an amendment date exists only on the
  // rows that were amended, a start date on every agreement.
  const times = usable
    .filter((f) => f.kind === "time")
    .sort(
      (a, b) =>
        b.filled - a.filled ||
        Number(/start|period|fiscal/i.test(b.name)) - Number(/start|period|fiscal/i.test(a.name)),
    );
  for (const f of times) {
    if (f.fullDates) {
      // One bar per date is noise; a year is a comparison.
      const bucket = timeBucket(f);
      add(bucket, true);
      add(derivedKey(bucket.startsWith("fiscal") ? "year" : "fiscal_year", f.name), false);
      add(derivedKey("quarter", f.name), false);
    } else {
      add(f.name, true);
    }
  }
  const categories = usable
    .filter((f) => f.kind === "category" && f.distinct > 1)
    .sort(
      (a, b) =>
        Number(PREFERRED_CATEGORIES.test(b.name)) - Number(PREFERRED_CATEGORIES.test(a.name)) ||
        a.distinct - b.distinct,
    );
  for (const f of categories) add(f.name, f.distinct <= MAX_CATEGORY_DISTINCT);
  for (const f of fields) if (!f.empty && f.kind !== "measure") add(f.name, false);
  return out;
}

export interface ValueOption {
  column: string;
  label: string;
  unit: Unit;
}

export function columnUnit(
  column: string,
  ctx?: ChartContext,
  field?: FieldProfile,
): Unit {
  if (column === COUNT_COLUMN) return "count";
  const known = ctx?.units?.[column];
  if (known) return known;
  if (columnMagnitude(column).money) return "cad";
  if (field?.money) return "cad";
  if (/(^|_)(count|n|number)$/i.test(column)) return "count";
  if (/(rate|percent|pct|share)/i.test(column)) return "percent";
  return "number";
}

/** Every number the rows could show, best first: dollars, then totals,
 * then everything else; counts last. */
export function valueOptions(
  fields: FieldProfile[],
  ctx?: ChartContext,
): ValueOption[] {
  const rank = (f: FieldProfile): number => {
    const unit = columnUnit(f.name, ctx, f);
    let score = 0;
    if (unit === "cad") score += 4;
    if (unit === "percent") score += 3;
    if (/^(value|total|amount|amount_cad)$/i.test(f.name)) score += 2;
    if (/^sum_/i.test(f.name)) score -= 1;
    if (unit === "count") score -= 3;
    return score;
  };
  const measures = fields
    .filter((f) => f.kind === "measure")
    .map((f, i) => ({ f, i, r: rank(f) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map(({ f }) => f);
  return [
    ...measures.map((f) => ({
      column: f.name,
      label: columnLabel(f.name, ctx),
      unit: columnUnit(f.name, ctx, f),
    })),
    { column: COUNT_COLUMN, label: "Number of records", unit: "count" as Unit },
  ];
}

/** A cell as a number in base units: `97524` in a `_kdollars` column is 97,524,000. */
export function scaledNumber(row: Record<string, unknown>, column: string, ctx?: ChartContext): number | null {
  const n = toNumber(row[column]);
  if (n === null) return null;
  const scale = ctx?.scales?.[column] ?? 1;
  return scale === 1 ? n : n * scale;
}

/** Columns holding a whole that `sum_*` parts may add up to. */
const TOTAL_COLUMN = /^(value|total|amount|amount_cad|total_value|total_amount)$/i;

/**
 * Columns that are parts of one whole: `sum_airfare`, `sum_lodging`…
 * Stacking draws them end to end, which claims they add up, so they
 * stack only when the rows prove it: a total column beside them that
 * they sum to in every row. Columns that merely share a prefix (travel
 * *by purpose* beside travel *by minister*) are not parts of anything.
 * Only parts with a non-zero value are kept: an all-zero part draws
 * nothing and still takes a legend slot.
 */
export function componentColumns(
  rows: Record<string, unknown>[],
  fields: FieldProfile[],
  ctx?: ChartContext,
): string[] {
  const nonZero = (c: string) => rows.some((r) => (toNumber(r[c]) ?? 0) !== 0);
  const sums = fields.filter((f) => f.kind === "measure" && /^sum_/i.test(f.name)).map((f) => f.name);
  if (sums.length < 2) return [];
  const total = fields.find((f) => f.kind === "measure" && TOTAL_COLUMN.test(f.name))?.name;
  if (!total) return [];
  const additive = rows.every((r) => {
    const t = scaledNumber(r, total, ctx);
    if (t === null) return true;
    const parts = sums.reduce((a, c) => a + (scaledNumber(r, c, ctx) ?? 0), 0);
    return Math.abs(parts - t) <= Math.max(1, Math.abs(t) * 0.005);
  });
  return additive ? sums.filter(nonZero) : [];
}

/** Whether adding rows of this unit together means anything: dollars
 * and counts do; rates, percentages and index points do not. */
export function isAdditiveUnit(unit: Unit): boolean {
  return unit === "cad" || unit === "count";
}

/** StatCan pivots: every measure column is a series in one unit. */
function seriesMeasureColumns(
  fields: FieldProfile[],
  ctx?: ChartContext,
): string[] {
  if (ctx?.source !== "statcan") return [];
  const measures = fields.filter((f) => f.kind === "measure").map((f) => f.name);
  const units = new Set(measures.map((c) => columnUnit(c, ctx)));
  return units.size === 1 ? measures : [];
}

function hasNegative(rows: Record<string, unknown>[], columns: string[]): boolean {
  return rows.some((r) => columns.some((c) => (toNumber(r[c]) ?? 0) < 0));
}

/**
 * Choose a grouping, the numbers and a form, or return null when the
 * rows have nothing worth plotting (fewer than two groups, nothing
 * numeric).
 *
 * - A time category with one row per period is a **line** when it is a
 *   continuous statistical series (StatCan, a rate, or many periods);
 *   money summed by fiscal year draws as **columns**, which keeps a
 *   partial year legible as a partial bar instead of a dip in a line.
 * - Names (departments, vendors) are **bars**, largest first.
 * - Parts of one whole (`sum_*` components) are **stacked**, but only
 *   when at least two parts carry real weight; a 99/1 split is a bar.
 * - Pies are never chosen: two or three parts read better as a stacked
 *   bar, and more read worse as a pie.
 */
export function inferChartSpec(
  rows: Record<string, unknown>[],
  ctx?: ChartContext,
): ChartSpec | null {
  if (rows.length < 2) return null;
  const fields = profileFields(rows);
  const category = categoryOptions(rows, fields, ctx).find(
    (o) => o.suggested && groupCount(rows, o.key) >= 2,
  );
  if (!category) return null;
  const values = valueOptions(fields, ctx);
  const value = values[0];
  const aggregate: Aggregate = value.column === COUNT_COLUMN ? "count" : "sum";
  const temporal = isTemporalKey(rows, category.key);
  const groups = groupCount(rows, category.key);

  const multi = seriesMeasureColumns(fields, ctx);
  if (temporal && multi.length >= 2) {
    return {
      type: "line",
      categoryColumn: category.key,
      valueColumn: multi[0],
      aggregate: "sum",
      seriesColumns: multi.slice(0, MAX_SERIES),
    };
  }

  const parts = componentColumns(rows, fields, ctx);
  if (parts.length >= 2 && !hasNegative(rows, parts)) {
    const totals = parts.map((c) => rows.reduce((n, r) => n + (toNumber(r[c]) ?? 0), 0));
    const whole = totals.reduce((a, b) => a + b, 0);
    const weighty = totals.filter((t) => whole > 0 && t / whole >= 0.05).length;
    if (weighty >= 2) {
      return {
        type: "stacked",
        categoryColumn: category.key,
        valueColumn: parts[0],
        aggregate: "sum",
        seriesColumns: parts.slice(0, MAX_SERIES),
      };
    }
  }

  const continuous =
    ctx?.source === "statcan" || value.unit === "percent" || groups > 12;
  const type: ChartType =
    temporal && groups >= 3 && isSeries(rows, category.key) && continuous ? "line" : "bar";
  return {
    type,
    categoryColumn: category.key,
    valueColumn: value.column,
    aggregate,
    seriesColumns: [value.column],
  };
}

/** The forms these rows can honestly take, for the type switcher. */
export function availableTypes(
  rows: Record<string, unknown>[],
  spec: ChartSpec,
  ctx?: ChartContext,
): ChartType[] {
  const out: ChartType[] = ["bar"];
  if (isTemporalKey(rows, spec.categoryColumn) && groupCount(rows, spec.categoryColumn) >= 2) {
    out.push("line");
  }
  const fields = profileFields(rows);
  const parts = componentColumns(rows, fields, ctx);
  const multi = seriesMeasureColumns(fields, ctx);
  const stackable = parts.length >= 2 ? parts : multi.length >= 2 ? multi : [];
  if (stackable.length >= 2 && !hasNegative(rows, stackable)) out.push("stacked");
  out.push("table");
  return out;
}

/**
 * The spec actually drawn: the inference, with any stored override laid
 * over it. Shared by the on-screen block and every export.
 */
export function resolveChartSpec(
  allRows: Record<string, unknown>[],
  overrides?: ChartOverrides,
  ctx?: ChartContext,
): ChartSpec | null {
  const rows = filterRows(allRows, overrides);
  if (rows.length === 0) return null;
  // A stored override outlives the run that produced it: re-running a
  // block against a reworded question returns different columns, and a
  // preference naming a column that is no longer there yields to the
  // fresh inference rather than drawing an empty chart.
  const columns = new Set(Object.keys(rows[0] ?? {}));
  const held = (name: string | undefined): string | undefined => {
    if (!name) return undefined;
    if (name === COUNT_COLUMN || columns.has(name)) return name;
    const d = parseDerived(name);
    return d && columns.has(d.column) ? name : undefined;
  };
  const category = held(overrides?.categoryColumn);
  const value = held(overrides?.valueColumn);

  const inferred = inferChartSpec(rows, ctx);
  if (!inferred) {
    // Inference declining is not a veto. A user who names both columns
    // has said more than the heuristic could work out.
    if (category && value) {
      let type: ChartType = overrides?.type ?? "bar";
      const picked = (overrides?.series ?? []).filter((c) => columns.has(c)).slice(0, MAX_SERIES);
      const many = picked.length >= 2 && type !== "table" && value !== COUNT_COLUMN;
      // A stack needs its parts: without two picked, it is a plain bar.
      if (type === "stacked" && !many) type = "bar";
      const seriesColumns = many ? picked : [value];
      return {
        type,
        categoryColumn: category,
        valueColumn: seriesColumns[0],
        aggregate: value === COUNT_COLUMN ? "count" : seriesColumns.length > 1 ? "sum" : (overrides?.aggregate ?? "sum"),
        seriesColumns,
      };
    }
    return null;
  }
  const categoryColumn = category ?? inferred.categoryColumn;
  const valueColumn = value ?? inferred.valueColumn;
  const aggregate: Aggregate =
    valueColumn === COUNT_COLUMN ? "count" : (overrides?.aggregate ?? (inferred.aggregate === "count" ? "sum" : inferred.aggregate));

  let type: ChartType;
  if (overrides?.type) type = overrides.type;
  else if (categoryColumn === inferred.categoryColumn && valueColumn === inferred.valueColumn) type = inferred.type;
  else if (inferred.type === "stacked" && categoryColumn !== inferred.categoryColumn && !value) type = "stacked";
  else type = isSeries(rows, categoryColumn) && (ctx?.source === "statcan" || groupCount(rows, categoryColumn) > 12) ? "line" : "bar";

  // Which numbers: series picked by hand win; a stacked chart draws its
  // parts; a multi-series line keeps its series unless the user picked
  // one number.
  const picked = (overrides?.series ?? []).filter((c) => columns.has(c)).slice(0, MAX_SERIES);
  let seriesColumns: string[];
  if (picked.length >= 2 && type !== "table") {
    seriesColumns = picked;
  } else if (picked.length === 1 && type !== "stacked") {
    seriesColumns = picked;
  } else if (type === "stacked") {
    const fields = profileFields(rows);
    const parts = componentColumns(rows, fields, ctx);
    const multi = seriesMeasureColumns(fields, ctx);
    seriesColumns = (parts.length >= 2 ? parts : multi).slice(0, MAX_SERIES);
    if (seriesColumns.length < 2) {
      type = "bar";
      seriesColumns = [valueColumn];
    }
  } else if (!value && inferred.seriesColumns.length > 1 && inferred.type !== "stacked") {
    seriesColumns = inferred.seriesColumns;
  } else {
    seriesColumns = [valueColumn];
  }
  return {
    type,
    categoryColumn,
    valueColumn: seriesColumns[0] ?? valueColumn,
    aggregate: seriesColumns.length > 1 ? "sum" : aggregate,
    seriesColumns,
  };
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  values: (number | null)[];
}

export interface ChartCategory {
  /** The value as it appears in the rows. */
  key: string;
  /** As printed: fiscal years with an en dash. */
  label: string;
  /** "in progress", "preliminary": drawn hatched or hollow, footnoted. */
  flag?: string;
}

export interface ChartModel {
  type: ChartType;
  orientation: "horizontal" | "vertical";
  temporal: boolean;
  categories: ChartCategory[];
  /** Visible series, each keeping the colour of its slot in `allSeries`. */
  series: ChartSeries[];
  allSeries: { key: string; label: string; color: string; hidden: boolean }[];
  unit: Unit;
  valueLabel: string;
  categoryLabel: string;
  /** Caption over the value axis of a column or line chart. */
  axisLabel: string;
  /** Groups not shown because of the top-N cap. */
  omitted: number;
  /** Rows whose value or label would not parse. */
  unusable: number;
  /** Rows that went into the chart. */
  rows: number;
  /** True when groups hold more than one row each (values were added). */
  combined: boolean;
  amendmentsCollapsed: number;
  /** Cumulative records left out of sums (they repeat earlier amounts). */
  cumulativeExcluded: number;
  showValues: boolean;
  showLegend: boolean;
  size: ChartSize;
  sort: SortOrder;
  topN: number;
  totalGroups: number;
  /** Groups the user's include/exclude/period filter left out. */
  filteredOut: number;
  aggregate: Aggregate;
  numberFormat: NumberFormat;
  /** Category key drawn in red; the rest are ink. */
  highlight?: string;
  /** Notes on shown categories only. */
  annotations: ChartAnnotation[];
  legendPosition: "top" | "bottom";
  categoryAxisLabel: string;
  /** Set when different kinds of record would be added into one group. */
  mixedKinds?: MixedKinds;
  /** The record-type filter in force, for the notes. */
  where?: { column: string; values: string[] };
  /** True when "All" still cannot show every group (past the hard cap). */
  capped: boolean;
}

/** "Contract value", "Total contract value", "Average salary", "Number of records". */
export function valueLabelFor(
  spec: ChartSpec,
  combined: boolean,
  ctx?: ChartContext,
): string {
  if (spec.valueColumn === COUNT_COLUMN || spec.aggregate === "count") {
    return "Number of records";
  }
  if (spec.seriesColumns.length > 1) {
    const unit = columnUnit(spec.valueColumn, ctx);
    return unit === "cad" ? "Dollars" : unit === "percent" ? "Percent" : "Value";
  }
  const label = columnLabel(spec.valueColumn, ctx);
  if (!combined) return label;
  if (/^(total|sum|average|number)\b/i.test(label)) return label;
  return `${spec.aggregate === "avg" ? "Average" : "Total"} ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

export function buildChartModel(
  allRows: Record<string, unknown>[],
  spec: ChartSpec,
  overrides: ChartOverrides = {},
  ctx?: ChartContext,
): ChartModel {
  const counting = spec.aggregate === "count" || spec.valueColumn === COUNT_COLUMN;
  const rows = filterRows(allRows, overrides);
  const deduped = latestAmendments(rows);
  // Cumulative records (a year-to-date total beside the monthly ones)
  // would double count in any sum.
  const kept = deduped.rows.filter((r) => r.is_cumulative !== true);
  const cumulativeExcluded = deduped.rows.length - kept.length;
  const fields = profileFields(rows);

  const allKeys = counting ? [COUNT_COLUMN] : spec.seriesColumns;
  const hidden = new Set(overrides.hiddenSeries ?? []);
  const allSeries = allKeys.map((key, i) => ({
    key,
    label: columnLabel(key, ctx),
    color: seriesColor(i, overrides.palette),
    hidden: allKeys.length > 1 && hidden.has(key),
  }));
  // At least one series stays: hiding the last would draw nothing.
  if (allSeries.every((s) => s.hidden)) allSeries[0].hidden = false;
  const visible = allSeries.filter((s) => !s.hidden);

  type Group = { key: string; order: number; sums: number[]; ns: number[]; partial: boolean };
  const groups = new Map<string, Group>();
  let unusable = 0;
  kept.forEach((row, idx) => {
    const key = englishPart(cellText(cellValue(row, spec.categoryColumn)));
    if (!key) {
      unusable += 1;
      return;
    }
    const nums = visible.map((s) => (counting ? 1 : scaledNumber(row, s.key, ctx)));
    if (nums.every((n) => n === null)) {
      unusable += 1;
      return;
    }
    const g = groups.get(key) ?? {
      key,
      order: idx,
      sums: visible.map(() => 0),
      ns: visible.map(() => 0),
      partial: false,
    };
    nums.forEach((n, i) => {
      if (n === null) return;
      g.sums[i] += n;
      g.ns[i] += 1;
    });
    if (row.in_progress === true) g.partial = true;
    groups.set(key, g);
  });

  const temporal =
    groups.size > 0 && Array.from(groups.keys()).every((k) => temporalKey(k) !== null);
  const grouped = Array.from(groups.values()).map((g) => ({
    ...g,
    values: g.sums.map((s, i) =>
      g.ns[i] === 0 ? null : spec.aggregate === "avg" && !counting ? s / g.ns[i] : s,
    ),
    time: temporalKey(g.key),
  }));
  const combined = kept.length - unusable > grouped.length;
  // The user's filter: categories in or out, and a period window.
  const include = overrides.include?.length ? new Set(overrides.include) : null;
  const exclude = new Set(overrides.exclude ?? []);
  const fromKey = overrides.periodFrom ? temporalKey(overrides.periodFrom) : null;
  const toKey = overrides.periodTo ? temporalKey(overrides.periodTo) : null;
  const parsed = grouped.filter(
    (g) =>
      (!include || include.has(g.key)) &&
      !exclude.has(g.key) &&
      (!temporal || g.time === null || ((fromKey === null || g.time >= fromKey) && (toKey === null || g.time <= toKey))),
  );
  const filteredOut = grouped.length - parsed.length;

  const sort: SortOrder =
    overrides.sort ?? (temporal ? "source" : spec.type === "line" ? "source" : "desc");
  const total = (vs: (number | null)[]) => vs.reduce<number>((a, b) => a + (b ?? 0), 0);
  if (temporal) {
    // A time axis always reads in time order, whichever form draws it;
    // "largest first" on years would scramble the story.
    parsed.sort((a, b) => (a.time as number) - (b.time as number));
    if (sort === "desc" || sort === "asc") {
      // Allowed only for bars of years, where a ranking can be the point.
      if (spec.type === "bar") {
        parsed.sort((a, b) => (sort === "desc" ? total(b.values) - total(a.values) : total(a.values) - total(b.values)));
      }
    }
  } else if (sort === "desc") {
    parsed.sort((a, b) => total(b.values) - total(a.values));
  } else if (sort === "asc") {
    parsed.sort((a, b) => total(a.values) - total(b.values));
  } else if (sort === "alpha") {
    parsed.sort((a, b) => a.key.localeCompare(b.key, "en-CA"));
  } else {
    parsed.sort((a, b) => a.order - b.order);
  }

  // The same cap whatever the form, so switching line → column never
  // drops periods. Names default to a top ten past twelve bars; "All"
  // draws up to MAX_ALL_BARS. Every cap is said on the chart, with the
  // control that lifts it.
  const cap = temporal ? MAX_TIME_POINTS : MAX_ALL_BARS;
  const requested = overrides.topN;
  const topN =
    requested === undefined
      ? temporal || parsed.length <= MAX_BARS
        ? 0
        : DEFAULT_TOP
      : requested;
  const limit = Math.min(topN > 0 ? topN : parsed.length, spec.type === "table" ? parsed.length : cap);
  // A capped time axis keeps the most recent periods.
  const shown =
    temporal && (sort === "source" || spec.type !== "bar")
      ? parsed.slice(Math.max(0, parsed.length - limit))
      : parsed.slice(0, limit);

  const unit = counting ? "count" : columnUnit(visible[0]?.key ?? spec.valueColumn, ctx, fields.find((f) => f.name === visible[0]?.key));
  const categoryLabel = columnLabel(spec.categoryColumn, ctx);
  const flagFor = (key: string, partial: boolean): string | undefined =>
    partial ? "in progress" : ctx?.flags?.[key];

  const multi = visible.length > 1;
  // One kind of record picked out of several: the title says which.
  const kind = overrides.where?.values.length === 1 && rows !== allRows ? kindLabel(overrides.where.values[0]) : "";
  const autoValueLabel = kind
    ? `${kind.charAt(0).toUpperCase()}${kind.slice(1)}: ${valueLabelFor(spec, combined, ctx).toLowerCase()}`
    : valueLabelFor(spec, combined, ctx);
  // Kinds of record summed into one group: drawn nowhere (see
  // `resolveChart`), offered as a choice instead.
  const mixed = !counting && combinedKinds(kept, spec.categoryColumn);
  return {
    type: spec.type,
    orientation: overrides.orientation ?? (temporal ? "vertical" : "horizontal"),
    temporal,
    categories: shown.map((g) => ({
      key: g.key,
      label: temporal ? formatPeriod(g.key) : (ctx?.categoryNames?.[g.key] ?? g.key),
      flag: flagFor(g.key, g.partial),
    })),
    series: visible.map((s, i) => ({
      key: s.key,
      label: s.label,
      color: s.color,
      values: shown.map((g) => g.values[i]),
    })),
    allSeries,
    unit,
    valueLabel: overrides.valueLabel?.trim() || autoValueLabel,
    categoryLabel,
    // A unitless series named for itself needs no axis caption: the
    // title already says "Canada · Food".
    axisLabel:
      overrides.axisLabel ??
      (() => {
        const vl = overrides.valueLabel?.trim() || autoValueLabel;
        return unit === "number" && allSeries.some((s) => s.label === vl) ? "" : defaultAxisLabel(unit, vl);
      })(),
    omitted: parsed.length - shown.length,
    unusable,
    rows: kept.length - unusable,
    combined,
    amendmentsCollapsed: deduped.collapsed,
    cumulativeExcluded,
    showValues:
      overrides.showValues ??
      (spec.type === "line" ? false : temporal ? shown.length <= 12 : true),
    showLegend: overrides.showLegend ?? (multi && spec.type !== "line"),
    size: overrides.size ?? "m",
    sort,
    topN,
    totalGroups: parsed.length,
    filteredOut,
    aggregate: counting ? "count" : spec.aggregate,
    // "%" only on percentages: dollars read as percent printed
    // "20471437366%". A stored "%" on other units falls back to auto.
    numberFormat: overrides.numberFormat === "percent" && unit !== "percent" ? "auto" : (overrides.numberFormat ?? "auto"),
    highlight: overrides.highlight && shown.some((g) => g.key === overrides.highlight) ? overrides.highlight : undefined,
    annotations: (overrides.annotations ?? []).filter((a) => a.text.trim() && shown.some((g) => g.key === a.category)),
    legendPosition: overrides.legendPosition ?? "top",
    categoryAxisLabel: overrides.categoryAxisLabel?.trim() ?? "",
    mixedKinds: mixed || undefined,
    where: overrides.where && overrides.where.values.length > 0 && rows !== allRows ? overrides.where : undefined,
    capped: shown.length < parsed.length && limit === cap && (topN === 0 || topN > cap),
  };
}

/** Record kinds that would be added together inside one group. */
function combinedKinds(rows: Record<string, unknown>[], categoryColumn: string): MixedKinds | false {
  const mixed = mixedKinds(rows, categoryColumn);
  if (!mixed) return false;
  const byGroup = new Map<string, Set<string>>();
  for (const r of rows) {
    const g = englishPart(cellText(cellValue(r, categoryColumn)));
    if (!g) continue;
    const set = byGroup.get(g) ?? new Set<string>();
    set.add(cellText(r[mixed.column]));
    byGroup.set(g, set);
  }
  return Array.from(byGroup.values()).some((s) => s.size > 1) ? mixed : false;
}

/** Every value label in one chart written at one precision. Stacked
 * totals count too: they are printed at the bar ends. */
export function modelFormatter(model: ChartModel): (v: number) => string {
  const values = model.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  if (model.type === "stacked") {
    model.categories.forEach((_, i) => values.push(model.series.reduce((a, s) => a + (s.values[i] ?? 0), 0)));
  }
  return valueFormatter(values, model.unit, model.numberFormat);
}

/** "Canadian dollars", "Percent", or what the numbers are. */
export function defaultAxisLabel(unit: Unit, valueLabel: string): string {
  if (unit === "cad") return "Canadian dollars";
  if (unit === "percent") return "Percent";
  return valueLabel;
}

/** "Contract value by department". */
export function defaultTitle(model: ChartModel): string {
  if (model.temporal) return model.valueLabel;
  return `${model.valueLabel} by ${model.categoryLabel.charAt(0).toLowerCase()}${model.categoryLabel.slice(1)}`;
}

/**
 * The honest small print under a chart: what was combined, what was cut,
 * what was skipped, and which values are provisional. Every cap and drop
 * is said here rather than silently applied.
 */
export function modelNotes(model: ChartModel): string[] {
  const notes: string[] = [];
  if (model.where) {
    notes.push(`Only ${model.where.values.map(kindLabel).join(", ")} records (${fieldLabel(model.where.column).toLowerCase()}).`);
  }
  if (model.omitted > 0) {
    notes.push(
      `Showing ${model.categories.length} of ${model.totalGroups} ${model.temporal ? "periods" : "groups"}.`,
    );
  }
  if (model.filteredOut > 0) {
    const kind = model.temporal ? "periods" : "groups";
    notes.push(`Filtered: ${model.totalGroups} of ${model.totalGroups + model.filteredOut} ${kind} included.`);
  }
  if (model.combined) {
    const how = model.aggregate === "avg" ? "averaged" : model.aggregate === "count" ? "counted" : "added up";
    notes.push(
      `${model.rows.toLocaleString("en-CA")} ${model.amendmentsCollapsed ? "agreements (latest amendment of each)" : "records"} ${how} into ${model.totalGroups + model.filteredOut} groups.`,
    );
  }
  if (model.cumulativeExcluded > 0) {
    notes.push(`${model.cumulativeExcluded} cumulative record${model.cumulativeExcluded === 1 ? "" : "s"} left out of the totals.`);
  }
  if (model.unusable > 0) notes.push(`${model.unusable} row${model.unusable === 1 ? "" : "s"} without a usable value skipped.`);
  const flagged = model.categories.filter((c) => c.flag);
  if (flagged.length > 0) {
    const byFlag = new Map<string, string[]>();
    for (const c of flagged) byFlag.set(c.flag as string, [...(byFlag.get(c.flag as string) ?? []), c.label]);
    for (const [flag, labels] of byFlag) {
      notes.push(`* ${labels.join(", ")}: ${flag}${flag === "in progress" ? "; figures will grow as records are published" : ""}.`);
    }
  }
  return notes;
}

/** Chart data as CSV: the drawn numbers, unformatted, one row per category. */
export function chartCsv(model: ChartModel): string {
  const esc = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const header = [model.categoryLabel, ...model.series.map((s) => s.label)];
  if (model.categories.some((c) => c.flag)) header.push("Note");
  const lines = [header.map(esc).join(",")];
  model.categories.forEach((c, i) => {
    const cells = [c.label, ...model.series.map((s) => (s.values[i] === null ? "" : String(s.values[i])))];
    if (header.length > model.series.length + 1) cells.push(c.flag ?? "");
    lines.push(cells.map(esc).join(","));
  });
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Width of `text` at `size`, in px. An estimate — no text metrics exist
 * while building a string — run a little wide so a gutter sized from it
 * does not clip.
 */
export function textWidth(text: string, size: number): number {
  let w = 0;
  for (const ch of text) {
    if (/[ilI.,:;'|!1]/.test(ch)) w += 0.3;
    else if (/[mwMW@%]/.test(ch)) w += 0.85;
    else if (/[A-Z0-9$]/.test(ch)) w += 0.64;
    else if (ch === " ") w += 0.3;
    else w += 0.54;
  }
  // Tuned for IBM Plex Sans, which runs a little wider than the system
  // sans these weights came from; erring wide keeps labels inside the
  // gutter on a phone.
  return w * size * 1.08;
}

function truncateToWidth(text: string, size: number, max: number): string {
  if (textWidth(text, size) <= max) return text;
  let out = text;
  while (out.length > 1 && textWidth(`${out}…`, size) > max) out = out.slice(0, -1);
  return `${out.trimEnd()}…`;
}

export function wrapText(text: string, size: number, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (textWidth(next, size) > max && line) {
      lines.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

const T = CHART_THEME;
const NUM_STYLE = "font-variant-numeric:tabular-nums";

function text(
  x: number,
  y: number,
  body: string,
  opts: {
    size?: number;
    fill?: string;
    anchor?: "start" | "middle" | "end";
    weight?: number;
    numeric?: boolean;
    italic?: boolean;
  } = {},
): string {
  const size = opts.size ?? 12;
  return (
    `<text x="${r(x)}" y="${r(y)}" font-size="${size}"` +
    `${opts.weight ? ` font-weight="${opts.weight}"` : ""}` +
    `${opts.italic ? ` font-style="italic"` : ""}` +
    ` fill="${opts.fill ?? T.muted}"${opts.anchor && opts.anchor !== "start" ? ` text-anchor="${opts.anchor}"` : ""}` +
    `${opts.numeric ? ` style="${NUM_STYLE}"` : ""}>${escapeXml(body)}</text>`
  );
}

function r(n: number): string {
  return String(Math.round(n * 10) / 10);
}

function hatchId(color: string): string {
  return `mqhatch${color.replace("#", "")}`;
}

/** Diagonal hatch in the series colour: a partial value is still a value,
 * drawn lighter so the eye does not read it as final. */
function hatchDefs(colors: string[]): string {
  return (
    `<defs>` +
    Array.from(new Set(colors))
      .map(
        (c) =>
          `<pattern id="${hatchId(c)}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
          `<rect width="6" height="6" fill="${c}" fill-opacity="0.28"/>` +
          `<line x1="0" y1="0" x2="0" y2="6" stroke="${c}" stroke-width="2.5"/></pattern>`,
      )
      .join("") +
    `</defs>`
  );
}

/** Square at the baseline, rounded (≤4px) at the data end. */
function barRect(
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  dir: "right" | "left" | "up" | "down",
  round = true,
): string {
  if (w <= 0 || h <= 0) return "";
  const rad = round ? Math.min(4, dir === "up" || dir === "down" ? w / 2 : h / 2, dir === "up" || dir === "down" ? h : w) : 0;
  if (rad <= 0.5) return `<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" fill="${fill}"/>`;
  let d: string;
  if (dir === "right") {
    d = `M${r(x)} ${r(y)}H${r(x + w - rad)}A${rad} ${rad} 0 0 1 ${r(x + w)} ${r(y + rad)}V${r(y + h - rad)}A${rad} ${rad} 0 0 1 ${r(x + w - rad)} ${r(y + h)}H${r(x)}Z`;
  } else if (dir === "left") {
    d = `M${r(x + w)} ${r(y)}H${r(x + rad)}A${rad} ${rad} 0 0 0 ${r(x)} ${r(y + rad)}V${r(y + h - rad)}A${rad} ${rad} 0 0 0 ${r(x + rad)} ${r(y + h)}H${r(x + w)}Z`;
  } else if (dir === "up") {
    d = `M${r(x)} ${r(y + h)}V${r(y + rad)}A${rad} ${rad} 0 0 1 ${r(x + rad)} ${r(y)}H${r(x + w - rad)}A${rad} ${rad} 0 0 1 ${r(x + w)} ${r(y + rad)}V${r(y + h)}Z`;
  } else {
    d = `M${r(x)} ${r(y)}V${r(y + h - rad)}A${rad} ${rad} 0 0 0 ${r(x + rad)} ${r(y + h)}H${r(x + w - rad)}A${rad} ${rad} 0 0 0 ${r(x + w)} ${r(y + h - rad)}V${r(y)}Z`;
  }
  return `<path d="${d}" fill="${fill}"/>`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface ChartFrame {
  title?: string;
  subtitle?: string;
  /** "Source: Statistics Canada, …" */
  source?: string;
  notes?: string[];
}

export interface RenderOptions {
  width?: number;
  /** Title above and source/notes below, inside the image. For the
   * standalone PNG/SVG download; on screen and in the documents those
   * are real text around the image instead. */
  frame?: ChartFrame;
}

const PLOT_HEIGHT: Record<ChartSize, number> = { s: 170, m: 240, l: 340 };
const ROW_HEIGHT: Record<ChartSize, number> = { s: 24, m: 30, l: 38 };

interface Part {
  body: string;
  height: number;
}

/**
 * Render to a standalone SVG string. Every mark carries a `<title>`,
 * which the browser shows natively on hover and which costs nothing in a
 * document. Returns "" for a table, which is drawn as a table.
 */
export function renderChartSvg(model: ChartModel, options: RenderOptions = {}): string {
  if (model.type === "table" || model.categories.length === 0 || model.series.length === 0) return "";
  const width = options.width ?? 720;
  const pad = options.frame ? 24 : 0;
  const inner = width - pad * 2;

  const blocks: Part[] = [];
  if (options.frame) blocks.push(frameHeader(options.frame, inner));
  const withLegend = model.showLegend && model.series.length > 1;
  if (withLegend && model.legendPosition === "top") blocks.push(legend(model, inner));
  blocks.push(
    model.type === "line"
      ? lineChart(model, inner)
      : model.orientation === "horizontal"
        ? horizontalBars(model, inner)
        : verticalBars(model, inner),
  );
  if (withLegend && model.legendPosition === "bottom") blocks.push(legend(model, inner));
  if (options.frame) {
    const foot = frameFooter(options.frame, inner);
    if (foot.height > 0) blocks.push(foot);
  }

  let y = pad;
  const body: string[] = [hatchDefs([...model.series.map((s) => s.color), ...(model.highlight ? [T.highlight, T.rest] : [])])];
  blocks.forEach((b, i) => {
    body.push(`<g transform="translate(${pad} ${r(y)})">${b.body}</g>`);
    y += b.height + (i < blocks.length - 1 ? 14 : 0);
  });
  const height = Math.ceil(y + pad);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(altText(model, options.frame?.title))}" style="font-family: ${T.font.replace(/"/g, "'")}">` +
    // Framed (downloads) carries its own stock; on screen and in a
    // document the chart sits on the page.
    `${options.frame ? `<rect width="${width}" height="${height}" fill="${T.surface}"/>` : ""}${body.join("")}</svg>`
  );
}

export function altText(model: ChartModel, title?: string): string {
  const form =
    model.type === "line" ? "Line chart" : model.type === "stacked" ? "Stacked bar chart" : "Bar chart";
  const first = model.categories[0]?.label;
  const last = model.categories[model.categories.length - 1]?.label;
  return `${form}: ${title || defaultTitle(model)}. ${model.categories.length} ${model.temporal ? `periods, ${first} to ${last}` : "groups"}.`;
}

function frameHeader(frame: ChartFrame, width: number): Part {
  const parts: string[] = [];
  let y = 0;
  if (frame.title) {
    for (const line of wrapText(frame.title, 20, width)) {
      y += 24;
      parts.push(text(0, y - 4, line, { size: 20, fill: T.ink, weight: 600 }));
    }
  }
  if (frame.subtitle) {
    for (const line of wrapText(frame.subtitle, 13, width)) {
      y += 18;
      parts.push(text(0, y - 3, line, { size: 13, fill: T.muted }));
    }
  }
  return { body: parts.join(""), height: y };
}

function frameFooter(frame: ChartFrame, width: number): Part {
  const parts: string[] = [];
  let y = 4;
  parts.push(`<line x1="0" y1="0" x2="${width}" y2="0" stroke="${T.grid}" stroke-width="1"/>`);
  const lines = [
    ...(frame.notes ?? []).flatMap((n) => wrapText(n, 11, width)),
    ...(frame.source ? wrapText(frame.source, 11, width) : []),
  ];
  if (lines.length === 0) return { body: "", height: 0 };
  for (const line of lines) {
    y += 15;
    parts.push(text(0, y - 3, line, { size: 11, fill: T.muted }));
  }
  return { body: parts.join(""), height: y };
}

function legend(model: ChartModel, width: number): Part {
  const parts: string[] = [];
  let x = 0;
  let y = 0;
  for (const s of model.series) {
    const label = truncateToWidth(s.label, 12, 220);
    const w = 14 + textWidth(label, 12) + 18;
    if (x > 0 && x + w > width) {
      x = 0;
      y += 20;
    }
    parts.push(
      `<rect x="${r(x)}" y="${r(y + 3)}" width="10" height="10" rx="2" fill="${s.color}"/>`,
      text(x + 14, y + 12, label, { size: 12, fill: T.body }),
    );
    x += w;
  }
  return { body: parts.join(""), height: y + 16 };
}

function tip(label: string, s: ChartSeries, v: number | null, unit: Unit, multi: boolean, flag?: string): string {
  const value = v === null ? "no value" : formatExact(v, unit);
  return `<title>${escapeXml(`${label}${multi ? ` · ${s.label}` : ""}: ${value}${flag ? ` (${flag})` : ""}`)}</title>`;
}

/** A single-series mark's colour: the series colour, or red for the
 * highlighted category and ink for the rest. */
function markColor(model: ChartModel, c: ChartCategory, s: ChartSeries): string {
  if (!model.highlight || model.series.length > 1) return s.color;
  return c.key === model.highlight ? T.highlight : T.rest;
}

function markFill(model: ChartModel, c: ChartCategory, s: ChartSeries): string {
  const color = markColor(model, c, s);
  return c.flag ? `url(#${hatchId(color)})` : color;
}

function annotationFor(model: ChartModel, c: ChartCategory): string {
  return model.annotations.find((a) => a.category === c.key)?.text.trim() ?? "";
}

const NOTE_STYLE = { size: 11, fill: T.muted, italic: true } as const;

function horizontalBars(model: ChartModel, width: number): Part {
  const { categories, series, unit } = model;
  const stacked = model.type === "stacked";
  const rowH = ROW_HEIGHT[model.size];
  const groupH = Math.min(stacked || series.length === 1 ? 24 : 32, rowH * (series.length > 1 && !stacked ? 0.8 : 0.66));
  const totals = categories.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0));
  const endValues = stacked ? totals : categories.map((_, i) => series[0].values[i] ?? 0);

  const fmt = modelFormatter(model);
  const valueText = (i: number, s?: ChartSeries): string => {
    const v = s ? s.values[i] : endValues[i];
    if (v === null || v === undefined) return "";
    return `${fmt(v)}${categories[i].flag ? "*" : ""}`;
  };
  const valueGutter = model.showValues
    ? Math.max(
        ...categories.map((_, i) =>
          stacked || series.length === 1
            ? textWidth(valueText(i), 12)
            : Math.max(...series.map((s) => textWidth(valueText(i, s), 11))),
        ),
      ) + 10
    : 8;
  const longest = Math.max(...categories.map((c) => textWidth(c.label, 12)));
  const labelGutter = Math.min(Math.max(80, longest + 4), width * 0.4);
  const plotLeft = labelGutter + 10;
  // Notes sit in their own column after the value labels.
  const notes = categories.map((c) => annotationFor(model, c));
  const noteGutter = notes.some(Boolean)
    ? Math.min(width * 0.3, Math.max(...notes.map((n) => textWidth(`— ${n}`, 11))) + 12)
    : 0;
  const plotWidth = Math.max(40, width - plotLeft - valueGutter - noteGutter);

  const all = stacked ? totals : series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = Math.max(0, ...all);
  const min = Math.min(0, ...all);
  const span = max - min || 1;
  const xAt = (v: number) => plotLeft + ((v - min) / span) * plotWidth;
  const zeroX = xAt(0);

  const parts: string[] = [];
  categories.forEach((c, i) => {
    const top = i * rowH;
    const cy = top + rowH / 2;
    parts.push(
      `<g><title>${escapeXml(c.label)}</title>${text(labelGutter, cy + 4, truncateToWidth(c.label, 12, labelGutter), { size: 12, fill: T.body, anchor: "end" })}</g>`,
    );
    if (stacked) {
      let acc = 0;
      const y = cy - groupH / 2;
      const last = series.reduce((k, s, j) => ((s.values[i] ?? 0) > 0 ? j : k), -1);
      series.forEach((s, j) => {
        const v = s.values[i] ?? 0;
        if (v <= 0) return;
        const x0 = xAt(acc);
        const x1 = xAt(acc + v);
        acc += v;
        // 2px surface gap between segments.
        const w = Math.max(0, x1 - x0 - (j === last ? 0 : 2));
        const fill = c.flag ? `url(#${hatchId(s.color)})` : s.color;
        parts.push(`<g>${tip(c.label, s, s.values[i], unit, true, c.flag)}${barRect(x0, y, w, groupH, fill, "right", j === last)}</g>`);
      });
      if (model.showValues) {
        parts.push(text(xAt(acc) + 6, cy + 4, valueText(i), { size: 12, fill: T.ink, numeric: true }));
      }
      if (notes[i]) {
        parts.push(text(width - noteGutter + 6, cy + 4, truncateToWidth(`— ${notes[i]}`, 11, noteGutter - 6), NOTE_STYLE));
      }
      return;
    }
    const n = series.length;
    const each = n === 1 ? groupH : (groupH - (n - 1) * 2) / n;
    if (notes[i]) {
      const nx = width - noteGutter + 6;
      parts.push(text(nx, cy + 4, truncateToWidth(`— ${notes[i]}`, 11, noteGutter - 6), NOTE_STYLE));
    }
    series.forEach((s, j) => {
      const v = s.values[i];
      if (v === null) return;
      const y = cy - groupH / 2 + j * (each + 2);
      const xv = xAt(v);
      const x = Math.min(zeroX, xv);
      const w = Math.max(1, Math.abs(xv - zeroX));
      const fill = markFill(model, c, s);
      parts.push(`<g>${tip(c.label, s, v, unit, n > 1, c.flag)}${barRect(x, y, w, each, fill, v < 0 ? "left" : "right")}</g>`);
      if (model.showValues) {
        const t = valueText(i, n === 1 ? undefined : s);
        parts.push(
          text(v < 0 ? x - 6 : x + w + 6, y + each / 2 + 4, t, {
            size: n === 1 ? 12 : 11,
            fill: T.ink,
            anchor: v < 0 ? "end" : "start",
            numeric: true,
          }),
        );
      }
    });
  });
  const plotH = categories.length * rowH;
  // The baseline: a hairline where the bars start.
  parts.push(`<line x1="${r(zeroX)}" y1="0" x2="${r(zeroX)}" y2="${plotH}" stroke="${T.axis}" stroke-width="1"/>`);
  if (!model.showValues) {
    // Without labels at the tips, a value axis carries the numbers.
    const ticks = niceTicks(min, max, 4).filter((t) => t >= min && t <= max);
    const labels = formatTicksAs(ticks, unit, model.numberFormat);
    ticks.forEach((t, i) => {
      const x = xAt(t);
      parts.push(
        `<line x1="${r(x)}" y1="0" x2="${r(x)}" y2="${plotH}" stroke="${T.grid}" stroke-width="1"/>`,
        text(x, plotH + 16, labels[i], { size: 11, anchor: "middle", numeric: true }),
      );
    });
  }
  let height = plotH + (model.showValues ? 0 : 20);
  if (model.categoryAxisLabel) {
    height += 18;
    parts.push(text(labelGutter, height - 4, truncateToWidth(model.categoryAxisLabel, 11, labelGutter), { size: 11, anchor: "end" }));
  }
  return { body: parts.join(""), height };
}

/**
 * Period labels along a horizontal axis, thinned to a regular step so
 * they never collide. The highlighted period is always labelled; its
 * neighbours give way.
 */
function xLabels(
  labels: string[],
  xAt: (i: number) => number,
  y: number,
  plotLeft: number,
  plotRight: number,
  mark = -1,
): string[] {
  const widest = Math.max(...labels.map((l) => textWidth(l, 11))) + 10;
  const band = labels.length > 1 ? (xAt(labels.length - 1) - xAt(0)) / (labels.length - 1) : widest;
  const step = Math.max(1, Math.ceil(widest / Math.max(1, band)));
  const last = labels.length - 1;
  // Always the last period; otherwise every `step`th counting back from it.
  let shown = labels.map((_, i) => (last - i) % step === 0);
  if (mark >= 0 && !shown[mark]) {
    shown = shown.map((on, i) => on && Math.abs(i - mark) * band >= (textWidth(labels[i], 11) + textWidth(labels[mark], 11)) / 2 + 6);
    shown[mark] = true;
  }
  // An edge label is anchored to stay inside the plot, which moves it
  // toward its neighbour: drop any label that would then touch one
  // already placed. The highlighted and the last period place first.
  const placed: [number, number][] = [];
  const out: string[] = [];
  const order = labels.map((_, i) => i).filter((i) => shown[i]);
  order.sort((a, b) => (b === mark ? 1 : 0) - (a === mark ? 1 : 0) || b - a);
  for (const i of order) {
    const l = labels[i];
    const x = xAt(i);
    const w = textWidth(l, 11);
    const anchor = x - w / 2 < plotLeft - 4 ? "start" : x + w / 2 > plotRight + 4 ? "end" : "middle";
    const left = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
    if (placed.some(([a, b]) => left < b + 6 && left + w > a - 6)) continue;
    placed.push([left, left + w]);
    out.push(text(x, y, l, { size: 11, anchor, numeric: true, ...(i === mark ? { fill: T.ink, weight: 600 } : {}) }));
  }
  return out;
}

/** Name labels under columns: each wrapped to at most two lines inside
 * its own column, or null when one will not fit (the chart then draws
 * bars across instead, where names have room). */
function columnLabelLines(labels: string[], band: number): string[][] | null {
  const room = band - 6;
  if (room < 24) return null;
  const out: string[][] = [];
  for (const l of labels) {
    const lines = wrapText(l, 11, room);
    if (lines.length > 2 || lines.some((x) => textWidth(x, 11) > room)) return null;
    out.push(lines);
  }
  return out;
}

function yAxis(
  ticks: number[],
  unit: Unit,
  yAt: (v: number) => number,
  left: number,
  right: number,
  format: NumberFormat = "auto",
): string[] {
  const labels = formatTicksAs(ticks, unit, format);
  return ticks.flatMap((t, i) => [
    `<line x1="${r(left)}" y1="${r(yAt(t))}" x2="${r(right)}" y2="${r(yAt(t))}" stroke="${t === 0 ? T.axis : T.grid}" stroke-width="1"/>`,
    text(left - 8, yAt(t) + 4, labels[i], { size: 11, anchor: "end", numeric: true }),
  ]);
}

function verticalBars(model: ChartModel, width: number): Part {
  const { categories, series, unit } = model;
  const fmt = modelFormatter(model);
  // Value labels only when every one fits its column; on a narrow
  // screen they would run together, and the y axis already reads.
  const tickLeft = 56;
  const roughBand = (width - tickLeft) / Math.max(1, categories.length);
  // Names that do not fit under their columns are never dropped or
  // overlapped: the chart turns to bars across, as on screen, in the
  // PNG, the SVG and the documents alike.
  const nameLines = model.temporal ? null : columnLabelLines(categories.map((c) => c.label), roughBand - 8);
  if (!model.temporal && !nameLines) return horizontalBars({ ...model, orientation: "horizontal" }, width);
  const labelW = (v: number | null, flag?: string) => (v === null ? 0 : textWidth(`${fmt(v)}${flag ? "*" : ""}`, 11));
  const fits = series.length === 1 || model.type === "stacked"
    ? categories.every((c, i) => labelW(model.type === "stacked" ? series.reduce((a, x) => a + (x.values[i] ?? 0), 0) : series[0].values[i], c.flag) <= roughBand - 6)
    : false;
  const showValues = model.showValues && fits;
  const stacked = model.type === "stacked";
  const plotH = PLOT_HEIGHT[model.size];
  const caption = model.axisLabel ? 18 : 0;
  const noteRoom = categories.some((c) => annotationFor(model, c)) ? 16 : 0;
  const top = caption + noteRoom + (showValues ? 18 : 6);
  const totals = categories.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0));
  const all = stacked ? totals : series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all), 5);
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const tickLabels = formatTicksAs(ticks, unit, model.numberFormat);
  const left = Math.max(...tickLabels.map((t) => textWidth(t, 11))) + 12;
  const plotW = width - left - 4;
  const band = plotW / categories.length;
  const groupW = Math.min(56, band * 0.68);
  const yAt = (v: number) => top + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
  const xMid = (i: number) => left + band * i + band / 2;

  const parts: string[] = yAxis(ticks, unit, yAt, left, left + plotW, model.numberFormat);
  if (caption) parts.push(text(0, 11, truncateToWidth(model.axisLabel, 11, width), { size: 11 }));
  categories.forEach((c, i) => {
    if (stacked) {
      let acc = 0;
      const last = series.reduce((k, s, j) => ((s.values[i] ?? 0) > 0 ? j : k), -1);
      series.forEach((s, j) => {
        const v = s.values[i] ?? 0;
        if (v <= 0) return;
        const y1 = yAt(acc);
        const y0 = yAt(acc + v);
        acc += v;
        const h = Math.max(0, y1 - y0 - (j === last ? 0 : 2));
        const fill = c.flag ? `url(#${hatchId(s.color)})` : s.color;
        parts.push(`<g>${tip(c.label, s, s.values[i], unit, true, c.flag)}${barRect(xMid(i) - groupW / 2, y0 + (j === last ? 0 : 2), groupW, h, fill, "up", j === last)}</g>`);
      });
      if (showValues) {
        parts.push(text(xMid(i), yAt(acc) - 6, `${fmt(totals[i])}${c.flag ? "*" : ""}`, { size: 11, fill: T.ink, anchor: "middle", numeric: true }));
      }
      return;
    }
    const n = series.length;
    const each = n === 1 ? groupW : (groupW - (n - 1) * 2) / n;
    series.forEach((s, j) => {
      const v = s.values[i];
      if (v === null) return;
      const x = xMid(i) - groupW / 2 + j * (each + 2);
      const y0 = yAt(Math.max(0, v));
      const h = Math.max(1, Math.abs(yAt(v) - yAt(0)));
      const fill = markFill(model, c, s);
      parts.push(`<g>${tip(c.label, s, v, unit, n > 1, c.flag)}${barRect(x, y0, each, h, fill, v < 0 ? "down" : "up")}</g>`);
      if (showValues && n === 1) {
        parts.push(
          text(x + each / 2, v < 0 ? yAt(v) + 14 : y0 - 6, `${fmt(v)}${c.flag ? "*" : ""}`, {
            size: 11,
            fill: T.ink,
            anchor: "middle",
            numeric: true,
          }),
        );
      }
    });
  });
  categories.forEach((c, i) => {
    const note = annotationFor(model, c);
    if (!note) return;
    const peak = stacked ? totals[i] : Math.max(0, ...series.map((s) => s.values[i] ?? 0));
    const y = yAt(peak) - (showValues ? 22 : 8);
    const room = Math.max(band * 1.8, 90);
    const anchor = i === 0 ? "start" : i === categories.length - 1 ? "end" : "middle";
    const x = anchor === "start" ? xMid(i) - groupW / 2 : anchor === "end" ? xMid(i) + groupW / 2 : xMid(i);
    parts.push(text(x, y, truncateToWidth(note, 11, room), { ...NOTE_STYLE, anchor }));
  });
  const marked = model.highlight ? categories.findIndex((c) => c.key === model.highlight) : -1;
  if (nameLines) {
    nameLines.forEach((lines, i) =>
      lines.forEach((line, k) =>
        parts.push(text(xMid(i), top + plotH + 16 + k * 13, line, { size: 11, anchor: "middle", ...(i === marked ? { fill: T.ink, weight: 600 } : {}) })),
      ),
    );
    const extra = nameLines.some((l) => l.length > 1) ? 13 : 0;
    return withCategoryCaption(model, parts, top + plotH + 22 + extra, left + plotW / 2);
  }
  parts.push(...xLabels(categories.map((c) => c.label), xMid, top + plotH + 16, left, left + plotW, marked));
  return withCategoryCaption(model, parts, top + plotH + 22, left + plotW / 2);
}

function lineChart(model: ChartModel, width: number): Part {
  const { categories, series, unit } = model;
  const fmt = modelFormatter(model);
  const plotH = PLOT_HEIGHT[model.size];
  const caption = model.axisLabel ? 18 : 0;
  const top = caption + 10 + (categories.some((c) => annotationFor(model, c)) ? 16 : 0);
  const values = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values);
  // Zero is kept in view unless the series lives far from it (a rate
  // between 5% and 10%): then the axis zooms, and its labels say so.
  const zoom = dataMin > 0 && dataMin / (dataMax || 1) > 0.45;
  const ticks = niceTicks(zoom ? dataMin : Math.min(0, dataMin), Math.max(0, dataMax), 5);
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const tickLabels = formatTicksAs(ticks, unit, model.numberFormat);
  const left = Math.max(...tickLabels.map((t) => textWidth(t, 11))) + 12;

  // End labels: the value for one series, the series name for several.
  const lastIdx = (s: ChartSeries) => {
    for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] !== null) return i;
    return -1;
  };
  const endLabel = (s: ChartSeries) => {
    const i = lastIdx(s);
    const v = i >= 0 ? (s.values[i] as number) : 0;
    const flag = i >= 0 && categories[i].flag ? "*" : "";
    return series.length === 1
      ? `${fmt(v)}${flag}`
      : `${truncateToWidth(s.label, 12, 150)} ${fmt(v)}${flag}`;
  };
  const right = Math.max(...series.map((s) => textWidth(endLabel(s), 12))) + 14;
  const plotW = Math.max(60, width - left - right);
  const n = categories.length;
  const xAt = (i: number) => (n === 1 ? left + plotW / 2 : left + (i / (n - 1)) * plotW);
  const yAt = (v: number) => top + plotH - ((v - lo) / (hi - lo || 1)) * plotH;

  const parts: string[] = yAxis(ticks, unit, yAt, left, left + plotW, model.numberFormat);
  if (caption) parts.push(text(0, 11, truncateToWidth(model.axisLabel, 11, width), { size: 11 }));
  series.forEach((s) => {
    let d = "";
    let pen = false;
    s.values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${r(xAt(i))} ${r(yAt(v))}`;
      pen = true;
    });
    parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
  });
  // Provisional points: a hollow ring, footnoted.
  series.forEach((s) => {
    s.values.forEach((v, i) => {
      if (v === null || !categories[i].flag) return;
      parts.push(`<circle cx="${r(xAt(i))}" cy="${r(yAt(v))}" r="4" fill="${T.surface}" stroke="${s.color}" stroke-width="2"/>`);
    });
  });
  if (model.showValues && n <= 16) {
    series.forEach((s) => {
      s.values.forEach((v, i) => {
        if (v === null || i === lastIdx(s)) return;
        parts.push(text(xAt(i), yAt(v) - 8, fmt(v), { size: 10, fill: T.body, anchor: "middle", numeric: true }));
      });
    });
  }
  // Hover targets larger than the marks.
  series.forEach((s) => {
    s.values.forEach((v, i) => {
      if (v === null) return;
      parts.push(`<circle cx="${r(xAt(i))}" cy="${r(yAt(v))}" r="9" fill="transparent">${tip(categories[i].label, s, v, unit, series.length > 1, categories[i].flag)}</circle>`);
    });
  });
  // End markers and labels, nudged apart so they never overlap.
  const ends = series
    .map((s) => ({ s, i: lastIdx(s) }))
    .filter((e) => e.i >= 0)
    .map((e) => ({ ...e, y: yAt(e.s.values[e.i] as number) }))
    .sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k++) {
    if (ends[k].y - ends[k - 1].y < 15) ends[k].y = ends[k - 1].y + 15;
  }
  for (const e of ends) {
    const x = xAt(e.i);
    const y = yAt(e.s.values[e.i] as number);
    if (!categories[e.i].flag) {
      parts.push(`<circle cx="${r(x)}" cy="${r(y)}" r="4" fill="${e.s.color}" stroke="${T.surface}" stroke-width="2"/>`);
    }
    parts.push(text(x + 9, e.y + 4, endLabel(e.s), { size: 12, fill: T.ink, numeric: true }));
  }
  // The highlighted period: a red point on every series.
  const marked = model.highlight ? categories.findIndex((c) => c.key === model.highlight) : -1;
  if (marked >= 0) {
    series.forEach((s) => {
      const v = s.values[marked];
      if (v === null) return;
      parts.push(`<circle cx="${r(xAt(marked))}" cy="${r(yAt(v))}" r="5" fill="${T.highlight}" stroke="${T.surface}" stroke-width="2"/>`);
    });
  }
  categories.forEach((c, i) => {
    const note = annotationFor(model, c);
    if (!note) return;
    const v = Math.max(...series.map((s) => s.values[i] ?? -Infinity));
    if (!Number.isFinite(v)) return;
    const x = xAt(i);
    const anchor = x - left < 60 ? "start" : left + plotW - x < 60 ? "end" : "middle";
    parts.push(
      `<line x1="${r(x)}" y1="${r(yAt(v) - 6)}" x2="${r(x)}" y2="${r(yAt(v) - 14)}" stroke="${T.muted}" stroke-width="1"/>`,
      text(x, yAt(v) - 18, truncateToWidth(note, 11, 180), { ...NOTE_STYLE, anchor }),
    );
  });
  parts.push(...xLabels(categories.map((c) => c.label), xAt, top + plotH + 18, left, left + plotW, marked));
  return withCategoryCaption(model, parts, top + plotH + 24, left + plotW / 2);
}

/** The category-axis caption, centred under the axis labels. */
function withCategoryCaption(model: ChartModel, parts: string[], height: number, cx: number): Part {
  if (!model.categoryAxisLabel) return { body: parts.join(""), height };
  parts.push(text(cx, height + 14, model.categoryAxisLabel, { size: 11, anchor: "middle" }));
  return { body: parts.join(""), height: height + 18 };
}

/**
 * Base64 data URI, so a chart can be embedded with ordinary Markdown
 * image syntax.
 */
export function svgToDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}
