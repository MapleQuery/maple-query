/**
 * The chart editor's model: what it offers for a chart, and what each
 * choice writes.
 *
 * Every editor control writes `ChartOverrides` and nothing else, so an
 * edited chart is the automatic chart plus a small, inspectable diff:
 * undo is the notebook's undo, persistence is the block's, and every
 * export resolves the same overrides through `resolveChart`. Kept free
 * of React so the mapping is tested directly (tests/chart-editor.test.ts).
 */

import {
  COUNT_COLUMN,
  MAX_SERIES,
  buildChartModel,
  categoryOptions,
  columnUnit,
  isAdditiveUnit,
  valueOptions,
  type Aggregate,
  type ChartOverrides,
  type ChartType,
} from "./chart";
import { profileFields } from "./fields";
import type { NumberFormat, Unit } from "./number-format";
import type { ResolvedChart } from "./notebook";

/** The forms the editor names. "Column" is a vertical bar. */
export type EditorType = "bar" | "column" | "line" | "stacked" | "table";

export const EDITOR_TYPES: { type: EditorType; label: string }[] = [
  { type: "bar", label: "Bar" },
  { type: "column", label: "Column" },
  { type: "line", label: "Line" },
  { type: "stacked", label: "Stacked bar" },
  { type: "table", label: "Table" },
];

/** "none": each category is one row, nothing is combined. */
export type EditorAggregate = "none" | Aggregate;

export const UNIT_LABEL: Record<Unit, string> = {
  cad: "$",
  percent: "%",
  count: "count",
  number: "number",
};

export const NUMBER_FORMATS: { value: NumberFormat; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "compact", label: "K / M / B" },
  { value: "full", label: "Full" },
  { value: "percent", label: "%" },
];

export interface EditorOptions {
  type: EditorType;
  types: { type: EditorType; label: string; enabled: boolean; reason?: string }[];
  categoryFields: { key: string; label: string; suggested: boolean }[];
  categoryColumn: string;
  /** Numbers the chart could draw, with their unit. */
  valueFields: { column: string; label: string; unit: Unit }[];
  valueColumn: string;
  /** Series currently drawn (more than one for line/stacked/grouped). */
  series: string[];
  /** Whether several numbers can be drawn together for this form. */
  multiSeries: boolean;
  aggregate: EditorAggregate;
  aggregates: { value: EditorAggregate; label: string; enabled: boolean; reason?: string }[];
  /** Every group before the filter, in the chart's order. */
  groups: { key: string; label: string; included: boolean }[];
  /** Periods, when the categories are a time axis. */
  periods: string[];
  temporal: boolean;
  /** Number formats, each with whether it suits the drawn unit. */
  numberFormats: { value: NumberFormat; label: string; enabled: boolean; reason?: string }[];
  /** Whether a sort applies to this form, and why not. */
  sort: { enabled: boolean; reason?: string };
  /** "Top", "First" (smallest first) or "Latest" (a time axis in order). */
  topWord: "Top" | "First" | "Latest";
  /** Preset counts to offer under "Show", all below the group count. */
  topOptions: number[];
}

/** Counts offered for "Show"; any other number can be typed. */
export const TOP_PRESETS = [3, 5, 10];

/**
 * Formats that suit a unit. "%" writes the value as a percentage, so it
 * is for values that are percentages (rates, shares): on dollars it
 * printed "20471437366%".
 */
export function numberFormatsFor(unit: Unit): EditorOptions["numberFormats"] {
  return NUMBER_FORMATS.map((f) =>
    f.value === "percent" && unit !== "percent"
      ? { ...f, enabled: false, reason: `"%" is for percentages and rates; these numbers are ${unit === "cad" ? "dollars" : unit === "count" ? "counts" : "not percentages"}.` }
      : f.value === "compact" && unit === "percent"
        ? { ...f, enabled: false, reason: "Percentages are not abbreviated." }
        : { ...f, enabled: true },
  );
}

export function editorTypeOf(type: ChartType, orientation: "horizontal" | "vertical"): EditorType {
  if (type === "bar") return orientation === "vertical" ? "column" : "bar";
  return type;
}

/** What choosing a form writes. Bars and stacked bars keep their direction. */
export function typeOverrides(t: EditorType, current: ChartOverrides = {}): ChartOverrides {
  switch (t) {
    case "bar":
      return { ...current, type: "bar", orientation: "horizontal" };
    case "column":
      return { ...current, type: "bar", orientation: "vertical" };
    case "stacked":
      return { ...current, type: "stacked" };
    case "line":
      return { ...current, type: "line", orientation: undefined };
    case "table":
      return { ...current, type: "table" };
  }
}

/** What the editor offers for one resolved chart. */
export function editorOptions(chart: ResolvedChart, overrides: ChartOverrides = {}): EditorOptions {
  const { dataset, ctx, spec, model } = chart;
  const rows = dataset.rows;
  const fields = profileFields(rows);
  const values = valueOptions(fields, ctx).filter((v) => v.column !== COUNT_COLUMN);
  const drawnUnit = columnUnit(spec.valueColumn, ctx);
  const sameUnit = values.filter((v) => v.unit === drawnUnit);
  const additive = isAdditiveUnit(model.unit);

  // Every group, unfiltered, uncapped: the filter's checklist.
  const all = buildChartModel(
    rows,
    { ...spec, type: "table" },
    { ...overrides, include: undefined, exclude: undefined, periodFrom: undefined, periodTo: undefined, topN: 0 },
    ctx,
  );
  const include = overrides.include?.length ? new Set(overrides.include) : null;
  const exclude = new Set(overrides.exclude ?? []);
  const groups = all.categories.map((c) => ({
    key: c.key,
    label: c.label,
    included: (include ? include.has(c.key) : true) && !exclude.has(c.key),
  }));

  const temporal = model.temporal;
  const type = editorTypeOf(model.type, model.orientation);
  const types = EDITOR_TYPES.map((t) => {
    if (t.type === "line" && !temporal) {
      return { ...t, enabled: false, reason: "A line needs a time axis (years, months)." };
    }
    if (t.type === "stacked" && (sameUnit.length < 2 || !additive)) {
      return {
        ...t,
        enabled: false,
        reason: !additive
          ? "Stacking adds values together, which these units do not allow."
          : "Stacking needs two or more numbers in the same unit.",
      };
    }
    return { ...t, enabled: true };
  });

  const counting = spec.aggregate === "count" || spec.valueColumn === COUNT_COLUMN;
  const aggregate: EditorAggregate = counting ? "count" : !model.combined ? "none" : spec.aggregate;
  const aggregates: EditorOptions["aggregates"] = model.combined
    ? [
        { value: "sum", label: "Sum", enabled: additive, reason: additive ? undefined : "These values do not add up (rates, indexes)." },
        { value: "avg", label: "Average", enabled: additive, reason: additive ? undefined : "Averaging rows of rates or indexes would mislead." },
        { value: "count", label: "Count of rows", enabled: true },
      ]
    : [
        { value: "none", label: "None (one row each)", enabled: true },
        { value: "count", label: "Count of rows", enabled: true },
      ];

  const ordered = temporal && type !== "bar" && type !== "column";
  const sort = ordered
    ? { enabled: false, reason: type === "line" ? "A line runs in time order; sorting it by value would scramble the years." : "A time axis reads in time order." }
    : type === "table" && temporal
      ? { enabled: false, reason: "A table of periods reads in time order." }
      : { enabled: true };
  const topWord: EditorOptions["topWord"] =
    temporal && (model.sort === "source" || type !== "column") ? "Latest" : model.sort === "asc" ? "First" : "Top";
  const groupTotal = model.totalGroups;
  return {
    type,
    types,
    categoryFields: categoryOptions(rows, fields, ctx).map((c) => ({ key: c.key, label: c.label, suggested: c.suggested })),
    categoryColumn: spec.categoryColumn,
    valueFields: values.map((v) => ({ column: v.column, label: v.label, unit: v.unit })),
    valueColumn: spec.valueColumn,
    series: spec.seriesColumns,
    multiSeries: (type === "line" || type === "stacked" || type === "bar" || type === "column") && sameUnit.length >= 2,
    aggregate,
    aggregates,
    groups,
    periods: temporal ? all.categories.map((c) => c.key) : [],
    temporal,
    numberFormats: numberFormatsFor(model.unit),
    sort,
    topWord,
    topOptions: TOP_PRESETS.filter((n) => n < groupTotal),
  };
}

/** Picking one number to draw. Clears hand-picked series. */
export function valueOverrides(column: string, current: ChartOverrides = {}): ChartOverrides {
  return { ...current, valueColumn: column, series: undefined };
}

/** Picking several numbers to draw together, in the order given. */
export function seriesOverrides(columns: string[], current: ChartOverrides = {}): ChartOverrides {
  const series = Array.from(new Set(columns)).slice(0, MAX_SERIES);
  if (series.length <= 1) return { ...current, series: undefined, valueColumn: series[0] ?? current.valueColumn };
  return { ...current, series, valueColumn: series[0] };
}

export function aggregateOverrides(a: EditorAggregate, current: ChartOverrides = {}): ChartOverrides {
  if (a === "count") return { ...current, aggregate: "count", valueColumn: COUNT_COLUMN, series: undefined };
  if (a === "none") return { ...current, aggregate: undefined, valueColumn: current.valueColumn === COUNT_COLUMN ? undefined : current.valueColumn };
  return {
    ...current,
    aggregate: a,
    valueColumn: current.valueColumn === COUNT_COLUMN ? undefined : current.valueColumn,
  };
}

/**
 * The filter as one list of included keys, or nothing when every group
 * is in. One representation, so "select all" always clears it.
 */
export function filterOverrides(included: string[], allKeys: string[], current: ChartOverrides = {}): ChartOverrides {
  const set = new Set(included);
  const everything = allKeys.every((k) => set.has(k));
  return { ...current, include: everything ? undefined : allKeys.filter((k) => set.has(k)), exclude: undefined };
}

export function annotationOverrides(
  notes: { category: string; text: string }[],
  current: ChartOverrides = {},
): ChartOverrides {
  const kept = notes.filter((n) => n.category && n.text.trim()).map((n) => ({ category: n.category, text: n.text.trim().slice(0, 80) }));
  return { ...current, annotations: kept.length > 0 ? kept : undefined };
}

/** Overrides with no effect dropped, so "nothing changed" stores nothing. */
export function compactOverrides(o: ChartOverrides): ChartOverrides {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as ChartOverrides;
}
