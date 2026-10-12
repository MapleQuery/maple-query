/**
 * Result rows → an SVG chart, as a pure function of the data.
 *
 * Two properties drive every decision here.
 *
 * **It renders to a string, not to a component tree.** The notebook's
 * Markdown and PDF exports run the blocks through `react-markdown` in a
 * detached iframe, so anything that exists only as mounted React is
 * absent from the exported report. A function that returns SVG markup
 * can be drawn on screen *and* embedded in the Markdown as an image, so
 * one definition serves both and neither can drift from the other.
 *
 * **The spec is inferred, not asked for.** Which column is the category
 * and which is the value is a structural question about the result set,
 * and the loop already paid for a model call to produce those rows. So
 * it is computed here — deterministically, offline, for free — and the
 * user can override it. The same reasoning the header detector uses.
 *
 * Colour, marks and labelling follow a validated single-hue spec:
 * `#005B9F` clears the lightness band, chroma floor and 3:1 contrast on
 * both the white card and white paper. Only one series is ever plotted,
 * so there is no legend — the block's question and the axis caption
 * already say what is drawn.
 */

import {
  cellText,
  cellValue,
  derivedKey,
  englishPart,
  isNoiseField,
  latestAmendments,
  fieldLabel,
  parseDerived,
  profileFields,
  temporalKey,
  toNumber,
  type FieldProfile,
} from "./fields";

export type ChartType = "bar" | "line";
/** How rows that share a category combine into one bar or point. */
export type Aggregate = "sum" | "avg" | "count";

/** The value "column" of a count: the number of rows in each group. */
export const COUNT_COLUMN = "__count";

export interface ChartSpec {
  type: ChartType;
  /** A column, or a derived time bucket ("fiscal_year:agreement_start_date"). */
  categoryColumn: string;
  /** A numeric column, or COUNT_COLUMN. */
  valueColumn: string;
  aggregate: Aggregate;
}

export interface ChartPoint {
  label: string;
  value: number;
}

export interface ChartData {
  points: ChartPoint[];
  /** Groups dropped by the cap below. Rendered, never swallowed. */
  omitted: number;
  /** Rows whose value or label would not parse. Also rendered. */
  unusable: number;
  /** Rows that went into the chart. */
  rows: number;
  /** Earlier amendments of the same agreement, left out of the sums. */
  amendmentsCollapsed?: number;
}

/** Bars past this stop being a comparison and start being a table. */
const MAX_BARS = 12;
/** Years as bars: short labels, so more fit. */
const MAX_TIME_BARS = 24;
/** A line can carry more, but not an unbounded number. */
const MAX_LINE_POINTS = 60;
/** More categories than this is a list, not something to chart. */
const MAX_CATEGORY_DISTINCT = 40;

const SERIES = "#005B9F";
const HAIRLINE = "#D3DADD";
const MUTED = "#5C6B75";
const INK = "#13181B";
const SURFACE = "#FFFFFF";
const FONT =
  "ui-sans-serif, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";

export { toNumber };

// ---------------------------------------------------------------------------
// Choosing what to plot
// ---------------------------------------------------------------------------

/** A category the chart can group by, with what to call it. */
export interface ChartOption {
  key: string;
  label: string;
  /** Shown first in the picker; the rest sit under "Other columns". */
  suggested: boolean;
}

/** Names a reader groups grants, contracts and spending by. */
const PREFERRED_CATEGORIES =
  /^(owner_org_title|department|recipient_legal_name|vendor_name|prog_name_en|recipient_province|province|geo|match_basis|recipient_country)$/i;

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

/**
 * A line for a series (one row per period: a StatCan table, a summary
 * the agent already grouped). Records added up by year are bars: their
 * years have gaps, and a line through them draws a trend that is not
 * there.
 */
function lineFits(rows: Record<string, unknown>[], key: string): boolean {
  if (!isTemporalKey(rows, key)) return false;
  const groups = groupCount(rows, key);
  return groups >= 3 && groups === latestAmendments(rows).rows.length;
}

/** Every way the rows could be grouped, best first. */
export function categoryOptions(
  rows: Record<string, unknown>[],
  fields: FieldProfile[] = profileFields(rows),
): ChartOption[] {
  const out: ChartOption[] = [];
  const add = (key: string, suggested: boolean) => {
    if (!out.some((o) => o.key === key)) {
      out.push({ key, label: fieldLabel(key), suggested });
    }
  };
  const usable = fields.filter((f) => !isNoiseField(f, fields));
  // The best-filled date first: an amendment date exists only on the
  // rows that were amended, a start date on every agreement.
  const times = usable
    .filter((f) => f.kind === "time")
    .sort(
      (a, b) =>
        b.filled - a.filled ||
        Number(/start|period/i.test(b.name)) - Number(/start|period/i.test(a.name)),
    );
  for (const f of times) {
    if (f.fullDates) {
      // One bar per agreement date is noise; a year is a comparison.
      const bucket = timeBucket(f);
      add(bucket, true);
      add(derivedKey(bucket.startsWith("fiscal") ? "year" : "fiscal_year", f.name), false);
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
  for (const f of fields) if (!f.empty) add(f.name, false);
  return out;
}

/** Every number the rows could show, best first. */
export function valueOptions(
  fields: FieldProfile[],
): { column: string; label: string; money: boolean }[] {
  const measures = fields
    .filter((f) => f.kind === "measure")
    .sort((a, b) => Number(b.money) - Number(a.money));
  return [
    ...measures.map((f) => ({ column: f.name, label: f.label, money: f.money })),
    { column: COUNT_COLUMN, label: "Number of records", money: false },
  ];
}

/** "Total agreement value", "Average salary", "Number of records". */
export function valueLabel(spec: ChartSpec, combined = true): string {
  if (spec.valueColumn === COUNT_COLUMN || spec.aggregate === "count") {
    return "Number of records";
  }
  const label = fieldLabel(spec.valueColumn);
  // One row per group: nothing was added up, so the value is as given.
  if (!combined) return label;
  // Already-summed columns ("Total agreement value") read as they are.
  if (/^(total|sum|average|number)\b/i.test(label)) return label;
  return `${spec.aggregate === "avg" ? "Average" : "Total"} ${label.toLowerCase()}`;
}

/** The caption under a chart: what it shows, grouped by what. */
export function chartTitle(spec: ChartSpec, combined = true): string {
  return `${valueLabel(spec, combined)} by ${fieldLabel(spec.categoryColumn).toLowerCase()}`;
}

/**
 * Choose a grouping, a number and a form, or return null when the rows
 * have nothing worth plotting.
 *
 * Rows the agent already summarised (one per fiscal year) and raw
 * records (one per agreement) go through the same rule: group by the
 * best category, add up the best measure. For a summary each group
 * holds one row, so the sum is the value as given; for records it is
 * the comparison the reader wanted. Identifiers and amendment counters
 * are never chosen.
 */
export function inferChartSpec(
  rows: Record<string, unknown>[],
): ChartSpec | null {
  if (rows.length < 2) return null;
  const fields = profileFields(rows);
  const category = categoryOptions(rows, fields).find(
    (o) => o.suggested && groupCount(rows, o.key) >= 2,
  );
  if (!category) return null;
  const value = valueOptions(fields)[0];
  return {
    type: lineFits(rows, category.key) ? "line" : "bar",
    categoryColumn: category.key,
    valueColumn: value.column,
    aggregate: value.column === COUNT_COLUMN ? "count" : "sum",
  };
}

/**
 * A chart block's stored preferences. Every field is optional: a block
 * that has never been touched stores nothing and gets the inference,
 * which is what makes a chart draw itself the moment it is inserted.
 */
export interface ChartOverrides {
  type?: ChartType;
  categoryColumn?: string;
  valueColumn?: string;
  aggregate?: Aggregate;
}

/**
 * The spec actually drawn: the inference, with any stored override laid
 * over it. Shared by the on-screen block and the export so the report
 * cannot disagree with the screen.
 */
export function resolveChartSpec(
  rows: Record<string, unknown>[],
  overrides?: ChartOverrides,
): ChartSpec | null {
  // A stored override outlives the run that produced it: re-running a
  // block against a reworded question returns different columns, and a
  // preference naming a column that is no longer there has to yield to
  // the fresh inference rather than draw an empty chart.
  const columns = new Set(Object.keys(rows[0] ?? {}));
  const held = (name: string | undefined): string | undefined => {
    if (!name) return undefined;
    if (name === COUNT_COLUMN || columns.has(name)) return name;
    const d = parseDerived(name);
    return d && columns.has(d.column) ? name : undefined;
  };
  const category = held(overrides?.categoryColumn);
  const value = held(overrides?.valueColumn);
  const aggregate = (v: string, fallback: Aggregate): Aggregate =>
    v === COUNT_COLUMN ? "count" : (overrides?.aggregate ?? fallback);

  const inferred = inferChartSpec(rows);
  if (!inferred) {
    // Inference declining is not a veto. A user who names both columns
    // has said more than the heuristic could work out.
    if (category && value) {
      return {
        type: overrides?.type ?? "bar",
        categoryColumn: category,
        valueColumn: value,
        aggregate: aggregate(value, "sum"),
      };
    }
    return null;
  }
  const valueColumn = value ?? inferred.valueColumn;
  const categoryColumn = category ?? inferred.categoryColumn;
  // A new grouping brings its own form (years draw as a line,
  // departments as bars) unless the user picked one.
  const type =
    overrides?.type ??
    (categoryColumn === inferred.categoryColumn
      ? inferred.type
      : lineFits(rows, categoryColumn)
        ? "line"
        : "bar");
  return {
    type,
    categoryColumn,
    valueColumn,
    aggregate: aggregate(
      valueColumn,
      valueColumn === COUNT_COLUMN ? "count" : inferred.aggregate === "count" ? "sum" : inferred.aggregate,
    ),
  };
}

/**
 * Group rows by the spec's category and combine each group's values,
 * then order for the form and cap. The cap and the drops come back as
 * counts so the caller can say what is missing rather than quietly
 * showing less.
 */
export function chartData(
  rows: Record<string, unknown>[],
  spec: ChartSpec,
): ChartData {
  const counting = spec.aggregate === "count" || spec.valueColumn === COUNT_COLUMN;
  const deduped = latestAmendments(rows);
  const groups = new Map<string, { sum: number; n: number }>();
  let unusable = 0;
  for (const row of deduped.rows) {
    const label = englishPart(cellText(cellValue(row, spec.categoryColumn)));
    const value = counting ? 1 : toNumber(row[spec.valueColumn]);
    if (value === null || !label) {
      unusable += 1;
      continue;
    }
    const g = groups.get(label) ?? { sum: 0, n: 0 };
    g.sum += value;
    g.n += 1;
    groups.set(label, g);
  }
  const parsed = Array.from(groups, ([label, g]) => ({
    label,
    value: spec.aggregate === "avg" && !counting ? g.sum / g.n : g.sum,
    key: temporalKey(label),
  }));

  const temporal = parsed.length > 0 && parsed.every((p) => p.key !== null);
  if (temporal) {
    // A time axis reads left to right (or top to bottom) in time order,
    // whichever form draws it.
    parsed.sort((a, b) => (a.key as number) - (b.key as number));
  } else if (spec.type === "bar") {
    parsed.sort((a, b) => b.value - a.value);
  }
  // Bars of years stay readable for longer than bars of names.
  const cap = spec.type === "line" ? MAX_LINE_POINTS : temporal ? MAX_TIME_BARS : MAX_BARS;
  // A capped time axis keeps the most recent periods.
  const points = temporal ? parsed.slice(-cap) : parsed.slice(0, cap);
  return {
    points: points.map(({ label, value }) => ({ label, value })),
    omitted: parsed.length - points.length,
    unusable,
    rows: deduped.rows.length - unusable,
    amendmentsCollapsed: deduped.collapsed,
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * Compact magnitude, hand-rolled rather than `Intl` so the same rows
 * always render the same string — the export has to match the screen.
 */
export function formatCompact(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  const scaled = (divisor: number, suffix: string): string => {
    const n = abs / divisor;
    const digits = n < 10 ? 1 : 0;
    return `${sign}${n.toFixed(digits)}${suffix}`;
  };
  if (abs >= 1e12) return scaled(1e12, "T");
  if (abs >= 1e9) return scaled(1e9, "B");
  if (abs >= 1e6) return scaled(1e6, "M");
  if (abs >= 1e3) return scaled(1e3, "K");
  if (Number.isInteger(value)) return String(value);
  return `${sign}${abs.toFixed(2)}`;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Width of `text` at `size`, in px. An estimate — there is no text
 * metric available while building a string — deliberately run a little
 * wide so a gutter sized from it does not clip.
 */
function textWidth(text: string, size: number): number {
  return text.length * size * 0.58;
}

function truncateToWidth(text: string, size: number, max: number): string {
  if (textWidth(text, size) <= max) return text;
  const room = Math.max(1, Math.floor(max / (size * 0.58)) - 1);
  return `${text.slice(0, room).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface RenderOptions {
  width?: number;
  /** Names the value axis. The block's question names the rest. */
  valueLabel?: string;
  /** "From 20 rows", when rows were combined into fewer bars. */
  groupedFrom?: string;
}

const LABEL_SIZE = 12;
const VALUE_SIZE = 12;

/**
 * The caption every surface draws under a chart: what is shown, and how
 * many rows were combined to get there.
 */
export function chartRenderOptions(data: ChartData, spec: ChartSpec): RenderOptions {
  const groups = data.points.length + data.omitted;
  const combined = data.rows > groups;
  return {
    valueLabel: chartTitle(spec, combined),
    groupedFrom: combined
      ? `${data.rows} ${data.amendmentsCollapsed ? "agreements (latest amendment each)" : "rows"} combined into ${groups} groups`
      : undefined,
  };
}

/**
 * Render to a standalone SVG string: no external font, no stylesheet, no
 * script. Every bar and point carries a `<title>`, which is the hover
 * layer a string-rendered chart can honestly provide — the browser reads
 * it natively on screen and it costs nothing in the PDF.
 */
export function renderChartSvg(
  data: ChartData,
  spec: ChartSpec,
  options: RenderOptions = {},
): string {
  if (data.points.length === 0) return "";
  const width = options.width ?? 720;
  return spec.type === "line"
    ? renderLine(data, spec, width, options)
    : renderBars(data, spec, width, options);
}

function renderBars(
  data: ChartData,
  spec: ChartSpec,
  width: number,
  options: RenderOptions,
): string {
  const { points } = data;
  const rowHeight = 28;
  const barThickness = 20; // ≤ 24px; the 8px remainder is the surface gap
  const top = 8;
  const captionHeight = captionLines(data, options).length * 16;
  const height = top + points.length * rowHeight + 8 + captionHeight;

  // Gutters: category names on the left, value labels at the tips. Both
  // are measured before anything is placed, so a label never overruns
  // the plot or gets clipped by it.
  const valueTexts = points.map((p) => formatCompact(p.value));
  const valueGutter =
    Math.max(...valueTexts.map((t) => textWidth(t, VALUE_SIZE))) + 12;
  // Wide, because this corpus names its categories "Department of
  // Crown-Indigenous Relations and Northern Affairs". Anything longer
  // still truncates, and the full name stays in the hover title.
  const labelGutter = Math.min(300, Math.max(96, width * 0.36));
  const plotLeft = labelGutter + 12;
  const plotWidth = Math.max(24, width - plotLeft - valueGutter);

  // Bars grow from a zero baseline. A negative value is rare in this
  // corpus but must not render as a positive one, so the scale spans
  // whatever range is actually present.
  const values = points.map((p) => p.value);
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const zeroX = plotLeft + ((0 - min) / span) * plotWidth;

  const parts: string[] = [];
  points.forEach((point, i) => {
    const y = top + i * rowHeight + (rowHeight - barThickness) / 2;
    const valueX = plotLeft + ((point.value - min) / span) * plotWidth;
    const x = Math.min(zeroX, valueX);
    const barWidth = Math.max(1, Math.abs(valueX - zeroX));
    const label = truncateToWidth(point.label, LABEL_SIZE, labelGutter);
    parts.push(
      `<g><title>${escapeXml(point.label)}: ${escapeXml(
        point.value.toLocaleString("en-CA"),
      )}</title>`,
      `<text x="${labelGutter}" y="${y + barThickness / 2 + 4}" ` +
        `text-anchor="end" font-family="${FONT}" font-size="${LABEL_SIZE}" ` +
        `fill="${MUTED}">${escapeXml(label)}</text>`,
      barPath(x, y, barWidth, barThickness, point.value < 0),
      `<text x="${
        point.value < 0 ? x - 6 : x + barWidth + 6
      }" y="${y + barThickness / 2 + 4}" text-anchor="${
        point.value < 0 ? "end" : "start"
      }" font-family="${FONT}" font-size="${VALUE_SIZE}" fill="${INK}">` +
        `${escapeXml(valueTexts[i])}</text>`,
      `</g>`,
    );
  });

  // A zero rule only where the data actually crosses it. With every bar
  // positive the bar ends are the axis, and the direct labels carry the
  // values, so no gridlines are drawn at all.
  if (min < 0) {
    parts.push(
      `<line x1="${zeroX}" y1="${top}" x2="${zeroX}" y2="${
        top + points.length * rowHeight
      }" stroke="${HAIRLINE}" stroke-width="1" />`,
    );
  }

  parts.push(
    ...caption(data, options, 0, top + points.length * rowHeight + 20),
  );
  return svgDocument(width, height, parts.join(""), chartAltText(data, spec));
}

/** Square at the baseline, 4px rounded at the data end. */
function barPath(
  x: number,
  y: number,
  w: number,
  h: number,
  negative: boolean,
): string {
  const r = Math.min(4, w);
  const d = negative
    ? `M ${x + w} ${y} H ${x + r} A ${r} ${r} 0 0 0 ${x} ${y + r} V ${
        y + h - r
      } A ${r} ${r} 0 0 0 ${x + r} ${y + h} H ${x + w} Z`
    : `M ${x} ${y} H ${x + w - r} A ${r} ${r} 0 0 1 ${x + w} ${y + r} V ${
        y + h - r
      } A ${r} ${r} 0 0 1 ${x + w - r} ${y + h} H ${x} Z`;
  return `<path d="${d}" fill="${SERIES}" />`;
}

function renderLine(
  data: ChartData,
  spec: ChartSpec,
  width: number,
  options: RenderOptions,
): string {
  const { points } = data;
  const top = 16;
  const plotHeight = 220;
  const captionHeight = captionLines(data, options).length * 16;
  const height = top + plotHeight + 42 + captionHeight;

  const values = points.map((p) => p.value);
  const rawMax = Math.max(...values);
  const rawMin = Math.min(...values);
  const max = niceCeil(Math.max(rawMax, 0));
  const min = rawMin < 0 ? -niceCeil(Math.abs(rawMin)) : 0;
  const span = max - min || 1;

  const ticks = [max, min + span / 2, min];
  const tickTexts = formatAxisTicks(ticks);
  const left = Math.max(...tickTexts.map((t) => textWidth(t, VALUE_SIZE))) + 12;
  const endText = formatCompact(points[points.length - 1].value);
  const right = textWidth(endText, VALUE_SIZE) + 16;
  const plotWidth = Math.max(24, width - left - right);

  const xAt = (i: number): number =>
    points.length === 1
      ? left + plotWidth / 2
      : left + (i / (points.length - 1)) * plotWidth;
  const yAt = (v: number): number =>
    top + plotHeight - ((v - min) / span) * plotHeight;

  const parts: string[] = [];
  // Three gridlines, hairline and solid. A line chart has no direct
  // label on every point, so the ticks carry the values the end label
  // does not.
  ticks.forEach((tick, i) => {
    const y = yAt(tick);
    parts.push(
      `<line x1="${left}" y1="${y}" x2="${
        left + plotWidth
      }" y2="${y}" stroke="${HAIRLINE}" stroke-width="1" />`,
      `<text x="${left - 8}" y="${
        y + 4
      }" text-anchor="end" font-family="${FONT}" font-size="${VALUE_SIZE}" ` +
        `fill="${MUTED}">${escapeXml(tickTexts[i])}</text>`,
    );
  });

  const d = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(p.value)}`)
    .join(" ");
  parts.push(
    `<path d="${d}" fill="none" stroke="${SERIES}" stroke-width="2" ` +
      `stroke-linejoin="round" stroke-linecap="round" />`,
  );

  // Hover targets on every point; a visible marker only on the last one,
  // where the value is also labelled.
  points.forEach((p, i) => {
    parts.push(
      `<circle cx="${xAt(i)}" cy="${yAt(p.value)}" r="8" fill="transparent">` +
        `<title>${escapeXml(p.label)}: ${escapeXml(
          p.value.toLocaleString("en-CA"),
        )}</title></circle>`,
    );
  });
  const lastX = xAt(points.length - 1);
  const lastY = yAt(points[points.length - 1].value);
  parts.push(
    // 2px surface ring so the marker stays legible over the line.
    `<circle cx="${lastX}" cy="${lastY}" r="4" fill="${SERIES}" ` +
      `stroke="${SURFACE}" stroke-width="2" />`,
    `<text x="${lastX + 8}" y="${
      lastY + 4
    }" font-family="${FONT}" font-size="${VALUE_SIZE}" fill="${INK}">` +
      `${escapeXml(endText)}</text>`,
  );

  // First and last category only. Every tick would collide, and the
  // tooltip carries the rest.
  const axisY = top + plotHeight + 18;
  parts.push(
    `<text x="${left}" y="${axisY}" font-family="${FONT}" ` +
      `font-size="${LABEL_SIZE}" fill="${MUTED}">${escapeXml(
        truncateToWidth(points[0].label, LABEL_SIZE, plotWidth / 2 - 8),
      )}</text>`,
  );
  if (points.length > 1) {
    parts.push(
      `<text x="${left + plotWidth}" y="${axisY}" text-anchor="end" ` +
        `font-family="${FONT}" font-size="${LABEL_SIZE}" fill="${MUTED}">` +
        `${escapeXml(
          truncateToWidth(
            points[points.length - 1].label,
            LABEL_SIZE,
            plotWidth / 2 - 8,
          ),
        )}</text>`,
    );
  }

  parts.push(...caption(data, options, 0, axisY + 20));
  return svgDocument(width, height, parts.join(""), chartAltText(data, spec));
}

/**
 * Round a maximum up to a clean number so ticks read as numbers.
 *
 * The ladder is finer than the usual 1/2/5 because that one wastes half
 * the plot on the common case: a 5.3M series rounds to 10M and the line
 * sits in the bottom half of its own chart.
 */
const TICK_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

function niceCeil(value: number): number {
  if (value <= 0) return 0;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;
  const step = TICK_LADDER.find((s) => normalized <= s) ?? 10;
  return step * magnitude;
}

/**
 * Format a tick set to one shared scale, so an axis never reads
 * `10M` above `5.0M`. Zero is always bare.
 */
function formatAxisTicks(values: number[]): string[] {
  const peak = Math.max(...values.map(Math.abs));
  const [divisor, suffix]: [number, string] =
    peak >= 1e12
      ? [1e12, "T"]
      : peak >= 1e9
        ? [1e9, "B"]
        : peak >= 1e6
          ? [1e6, "M"]
          : peak >= 1e3
            ? [1e3, "K"]
            : [1, ""];
  const scaled = values.map((v) => v / divisor);
  const digits = scaled.every((n) => Number.isInteger(n)) ? 0 : 1;
  return values.map((v) =>
    v === 0 ? "0" : `${(v / divisor).toFixed(digits)}${suffix}`,
  );
}

function captionLines(data: ChartData, options: RenderOptions): string[] {
  const lines: string[] = [];
  if (options.valueLabel) lines.push(options.valueLabel);
  const notes: string[] = [];
  // Never a silent cap: what was left out is part of the chart.
  if (data.omitted > 0) notes.push(`${data.omitted} more not shown`);
  if (options.groupedFrom) notes.push(options.groupedFrom);
  if (data.unusable > 0) notes.push(`${data.unusable} non-numeric skipped`);
  if (notes.length > 0) lines.push(notes.join(" · "));
  return lines;
}

function caption(
  data: ChartData,
  options: RenderOptions,
  x: number,
  y: number,
): string[] {
  return captionLines(data, options).map(
    (line, i) =>
      `<text x="${x}" y="${y + i * 16}" font-family="${FONT}" ` +
      `font-size="11" fill="${MUTED}">${escapeXml(line)}</text>`,
  );
}

function chartAltText(data: ChartData, spec: ChartSpec): string {
  const form = spec.type === "line" ? "Line chart" : "Bar chart";
  return `${form}: ${chartTitle(spec, data.rows > data.points.length + data.omitted)}, ${data.points.length} of ${data.points.length + data.omitted} groups.`;
}

function svgDocument(
  width: number,
  height: number,
  body: string,
  alt: string,
): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${Math.round(
      height,
    )}" viewBox="0 0 ${width} ${Math.round(height)}" role="img" ` +
    `aria-label="${escapeXml(alt)}">` +
    `<rect width="${width}" height="${Math.round(
      height,
    )}" fill="${SURFACE}" />${body}</svg>`
  );
}

/**
 * Base64 data URI, so the chart can be embedded with ordinary Markdown
 * image syntax. That is what carries it through the export: the print
 * pipeline renders Markdown with no raw-HTML plugin, and an `![](…)`
 * image needs none.
 */
export function svgToDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}
