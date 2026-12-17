/**
 * What each column of a result set *is*, and what to call it.
 *
 * Rows reach the notebook in two shapes: summaries the agent already
 * grouped (`fiscal_year`, `sum_agreement_value`) and raw records from a
 * live source (`ref_number`, `amendment_number`, `agreement_value`,
 * `agreement_start_date`, `recipient_legal_name`, …). A chart or table
 * that treats every column alike plots an identifier against an
 * amendment counter. So each column gets a kind, decided from its name
 * and its values, and a readable label; the chart and the table both
 * build on this one definition.
 */

import { isGeneratedColumnName } from "./columns";

export type FieldKind =
  /** Identifies a record: never an axis or a value by default. */
  | "id"
  /** A date, year, fiscal year or period. */
  | "time"
  /** A number worth adding up or comparing. */
  | "measure"
  /** A short label with repeats: a department, province, recipient. */
  | "category"
  /** Free text: titles, descriptions. */
  | "text";

export interface FieldProfile {
  name: string;
  kind: FieldKind;
  label: string;
  /** Dollars, by name: formatted as money in tables. */
  money: boolean;
  /** Distinct non-empty values. */
  distinct: number;
  /** Rows with a value. */
  filled: number;
  /** Every value empty. */
  empty: boolean;
  /** Full dates (YYYY-MM-DD): worth bucketing by year to chart. */
  fullDates: boolean;
}

/** Share of values that must fit a kind for the column to take it. */
const SHARE = 0.8;

const ID_NAME =
  /(^|_)(id|ids|uuid|ref|ref_number|reference_number|number|num|no|code|bn|business_number|postal_code|key)$/i;
const MONEY_NAME =
  /(amount|amt|cost|costs|expend|expenditure|spend|spending|paid|payment|price|salary|revenue|budget|dollars|montant|valeur|_value$|^value_|contract_value|agreement_value)/i;
const TIME_NAME = /(date|period|year|month|quarter|fiscal|_at$)/i;

const YEAR_RE = /^(1[89]\d{2}|2[01]\d{2})$/;
const FISCAL_RE = /^(1[89]\d{2}|2[01]\d{2})\s*[-/]\s*(\d{2}|\d{4})$/;
const ISO_RE = /^\d{4}-\d{2}(-\d{2})?/;
const FULL_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
/** "GC-2018-Q2-00087", "ABC123456": codes, not names. */
const CODE_RE = /^(?=.*\d)[A-Z0-9][A-Z0-9\-_/.:]{4,}$/i;

/** Names people already have a word for. */
const KNOWN_LABELS: Record<string, string> = {
  owner_org_title: "Department",
  owner_org: "Department code",
  recipient_legal_name: "Recipient",
  recipient_operating_name: "Recipient (operating name)",
  recipient_country: "Recipient country",
  recipient_province: "Recipient province",
  recipient_city: "Recipient city",
  recipient_type: "Recipient type",
  agreement_value: "Agreement value",
  agreement_title_en: "Agreement",
  agreement_start_date: "Start date",
  agreement_end_date: "End date",
  agreement_type: "Agreement type",
  prog_name_en: "Program",
  prog_purpose_en: "Program purpose",
  description_en: "Description",
  ref_number: "Reference",
  amendment_number: "Amendment",
  amendment_date: "Amendment date",
  vendor_name: "Vendor",
  contract_value: "Contract value",
  contract_date: "Contract date",
  match_basis: "Matched by",
  count: "Number of records",
  period: "Period",
  value: "Value",
  _id: "Row",
};

export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).trim();
}

/**
 * Tolerant numeric read. Values arrive as real numbers and as strings
 * with thousands separators, currency marks, trailing percents and
 * accounting parens for negatives.
 */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const negated = /^\(.*\)$/.test(raw);
  const cleaned = raw.replace(/[()$,\s  ]/g, "").replace(/%$/, "");
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return negated ? -Math.abs(n) : n;
}

/** A sortable key for a temporal label, or null if it is not one. */
export function temporalKey(label: string): number | null {
  const s = label.trim();
  const year = YEAR_RE.exec(s);
  if (year) return Number(year[1]);
  const fiscal = FISCAL_RE.exec(s);
  // "2024-25" is a fiscal year; "2024-01" is January (an ISO month),
  // which read as a fiscal year gave every month of 2024 the same key.
  if (fiscal && isFiscalEnd(Number(fiscal[1]), fiscal[2])) return Number(fiscal[1]);
  if (ISO_RE.test(s)) {
    const t = Date.parse(s.length === 7 ? `${s}-01` : s);
    if (Number.isFinite(t)) return t;
  }
  return quarterKey(s);
}

/** Whether "2024-25" / "2024-2025" names consecutive years (a fiscal year). */
function isFiscalEnd(start: number, endRaw: string): boolean {
  const end = endRaw.length === 4 ? Number(endRaw) : Number(String(start).slice(0, 2) + endRaw);
  return end === start + 1;
}

const QUARTER_YEAR_FIRST_RE = /^(1[89]\d{2}|2[01]\d{2})(?:\s*[-–/]\s*\d{2,4})?\s*[-–/ ]?\s*Q([1-4])\b/i;
const QUARTER_FIRST_RE = /^Q([1-4])\b(?:\s*(?:FY\s*)?[-–/ ]?\s*(1[89]\d{2}|2[01]\d{2}))?/i;

/**
 * Quarters as time: "2025 Q3", "2025-Q3", "2025-26 Q1", "Q3 2025",
 * "Q1 (Jan–Mar)". A quarter in a year sorts as year + (q − 1) / 4, in
 * step with plain years; a bare quarter sorts by its number.
 */
function quarterKey(s: string): number | null {
  const a = QUARTER_YEAR_FIRST_RE.exec(s);
  if (a) return Number(a[1]) + (Number(a[2]) - 1) / 4;
  const b = QUARTER_FIRST_RE.exec(s);
  if (b) return b[2] ? Number(b[2]) + (Number(b[1]) - 1) / 4 : Number(b[1]);
  return null;
}

/**
 * "Global Affairs Canada | Affaires mondiales Canada" → "Global Affairs
 * Canada". Federal tables write bilingual names in one cell.
 */
export function englishPart(text: string): string {
  const i = text.indexOf(" | ");
  return i > 0 ? text.slice(0, i) : text;
}

// ---------------------------------------------------------------------------
// Derived time buckets ("fiscal_year:agreement_start_date")
// ---------------------------------------------------------------------------

export type Bucket = "year" | "fiscal_year" | "quarter";
const DERIVED_RE = /^(year|fiscal_year|quarter|month):(.+)$/;

export function derivedKey(bucket: Bucket, column: string): string {
  return `${bucket}:${column}`;
}

export function parseDerived(
  key: string,
): { bucket: Bucket | "month"; column: string } | null {
  const m = DERIVED_RE.exec(key);
  return m
    ? { bucket: m[1] as Bucket | "month", column: m[2] }
    : null;
}

/** The value of `key` in `row`, deriving a time bucket when it names one. */
export function cellValue(row: Record<string, unknown>, key: string): unknown {
  if (key in row) return row[key];
  const d = parseDerived(key);
  if (!d) return undefined;
  const m = /^(\d{4})-(\d{2})/.exec(cellText(row[d.column]));
  if (!m) return "";
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (d.bucket === "year") return String(year);
  if (d.bucket === "month") return `${m[1]}-${m[2]}`;
  // Calendar quarters: "2025 Q3".
  if (d.bucket === "quarter") return `${year} Q${Math.floor((month - 1) / 3) + 1}`;
  // The federal fiscal year starts on April 1.
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String(start + 1).slice(2)}`;
}

// ---------------------------------------------------------------------------
// Magnitude carried in a column's name
// ---------------------------------------------------------------------------

/**
 * Federal open-data tables often publish money in thousands and say so
 * only in the column name: `operational_activities_kdollars`,
 * `expenditures_thousands`, `budget_millions`, `Amount ($000)`, `Value
 * (x 1,000)`. Read as plain numbers, $97,524 thousand prints as "$97.5K"
 * instead of "$97.5M", which is wrong by a factor of a thousand. This
 * says how much one stored unit is worth, so a chart can print the real
 * magnitude.
 *
 * StatCan is not read here: its tool multiplies its scalar factor out
 * before the rows leave the server (`statcan_tools.scale_value`), so
 * applying "thousands" again would be wrong in the other direction.
 */
export interface ColumnMagnitude {
  /** Base units per stored unit: 1000 for thousands. */
  scale: number;
  /** The name says dollars. */
  money: boolean;
}

const THOUSANDS =
  /(^|_)k(dollars|\$|cad)$|(^|[_\s(])(in_)?thousands?(_of_dollars)?($|[_\s)])|\(\s*\$?\s*000s?\s*\)|(^|_)000s?_?(dollars|cad|\$)?$|\(\s*x\s*1[,\s]?000\s*\)|\$\s*thousands?/i;
const MILLIONS =
  /(^|_)m(dollars|\$|cad)$|(^|[_\s(])(in_)?millions?(_of_dollars)?($|[_\s)])|\(\s*\$?\s*000[,\s]?000s?\s*\)|\(\s*x\s*1[,\s]?000[,\s]?000\s*\)|\$\s*millions?/i;
const BILLIONS = /(^|[_\s(])(in_)?billions?(_of_dollars)?($|[_\s)])|(^|_)b(dollars|cad)$/i;
const DOLLAR_HINT = /dollar|\$|cad|montant|amount|expend|spend|cost|budget|value/i;

export function columnMagnitude(name: string): ColumnMagnitude {
  const scale = BILLIONS.test(name) ? 1e9 : MILLIONS.test(name) ? 1e6 : THOUSANDS.test(name) ? 1e3 : 1;
  return { scale, money: scale !== 1 && DOLLAR_HINT.test(name) };
}

/** "operational_activities_kdollars" → "operational_activities": the
 * unit moves to the formatting, out of the label. */
export function stripMagnitude(name: string): string {
  return name
    .replace(/_(k|m|b)(dollars|cad)$/i, "")
    .replace(/_(in_)?(thousands|millions|billions)(_of_dollars)?$/i, "")
    .replace(/_?000s?_?(dollars|cad)?$/i, "")
    .replace(/_dollars$/i, "")
    .replace(/\s*\((\$?\s*000s?|x\s*1[,\s]?000([,\s]?000)?|\$?\s*(thousands|millions))\)\s*$/i, "");
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

function sentence(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** "agreement_value" → "Agreement value"; "fiscal_year:x" → "Fiscal year (X)". */
export function fieldLabel(name: string): string {
  const d = parseDerived(name);
  if (d) {
    const of = fieldLabel(d.column).toLowerCase();
    const what = d.bucket === "fiscal_year" ? "Fiscal year" : sentence(d.bucket);
    return `${what} (${of})`;
  }
  if (KNOWN_LABELS[name]) return KNOWN_LABELS[name];
  const bare = stripMagnitude(name);
  if (bare !== name && bare) return fieldLabel(bare);
  const gen = /^__col_(\d+)$/.exec(name);
  if (gen && isGeneratedColumnName(name)) return `Column ${gen[1]} (unnamed)`;
  const sum = /^sum_(.+)$/.exec(name);
  if (sum) return `Total ${fieldLabel(sum[1]).toLowerCase()}`;
  const words = name
    .replace(/_(en|fr|e|f)$/i, "")
    .replace(/[_\s]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim();
  return sentence(words.toLowerCase());
}

// ---------------------------------------------------------------------------
// Profiling
// ---------------------------------------------------------------------------

function share(values: string[], test: (v: string) => boolean): number {
  if (values.length === 0) return 0;
  let n = 0;
  for (const v of values) if (test(v)) n += 1;
  return n / values.length;
}

export function profileField(
  rows: Record<string, unknown>[],
  name: string,
): FieldProfile {
  const values = rows.map((r) => cellText(r[name])).filter((v) => v !== "");
  const distinct = new Set(values).size;
  const base = {
    name,
    label: fieldLabel(name),
    money: (MONEY_NAME.test(name) || columnMagnitude(name).money) && !/count/i.test(name),
    distinct,
    filled: values.length,
    empty: values.length === 0,
    fullDates: false,
  };
  if (values.length === 0) return { ...base, kind: "text" };

  const numeric = share(values, (v) => toNumber(v) !== null) >= SHARE;
  const temporal = share(values, (v) => temporalKey(v) !== null) >= SHARE;
  const idName = ID_NAME.test(name);

  if (temporal && (!numeric || TIME_NAME.test(name))) {
    return {
      ...base,
      kind: "time",
      fullDates: share(values, (v) => FULL_DATE_RE.test(v)) >= SHARE,
    };
  }
  if (numeric) return { ...base, kind: idName ? "id" : "measure" };

  const unique = distinct / values.length;
  if (idName || (share(values, (v) => CODE_RE.test(v)) >= SHARE && unique > 0.9)) {
    return { ...base, kind: "id" };
  }
  const avgLength =
    values.reduce((n, v) => n + englishPart(v).length, 0) / values.length;
  // Long and mostly different: prose. Long but repeated (department
  // names) is still something to group by.
  if (avgLength > 60 && unique > 0.5) return { ...base, kind: "text" };
  return { ...base, kind: "category" };
}

export function profileFields(rows: Record<string, unknown>[]): FieldProfile[] {
  return Object.keys(rows[0] ?? {}).map((name) => profileField(rows, name));
}

/**
 * Columns a reader rarely needs: empty ones, internal row ids, amendment
 * counters, a department code beside its name, and French twins of
 * English columns. Hidden by default, one click away.
 */
export function isNoiseField(f: FieldProfile, all: FieldProfile[]): boolean {
  if (f.empty) return true;
  const names = new Set(all.map((x) => x.name));
  if (f.name === "_id" || f.name === "amendment_number") return true;
  if (f.name === "owner_org" && names.has("owner_org_title")) return true;
  const fr = /^(.*)_fr$/.exec(f.name);
  if (fr && names.has(`${fr[1]}_en`)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Amendments
// ---------------------------------------------------------------------------

/**
 * One row per agreement: the latest amendment of each.
 *
 * Grants and contracts republish an agreement once per amendment, each
 * row carrying the agreement's value as amended (sometimes a negative
 * adjustment). Adding every row double counts, and was charting a
 * fiscal year at -$7.1M. The same rule the agent's own queries use.
 * Rows without a reference number pass through untouched.
 */
export function latestAmendments(rows: Record<string, unknown>[]): {
  rows: Record<string, unknown>[];
  collapsed: number;
} {
  if (!rows.some((r) => cellText(r.ref_number) && "amendment_number" in r)) {
    return { rows, collapsed: 0 };
  }
  const best = new Map<string, Record<string, unknown>>();
  const loose: Record<string, unknown>[] = [];
  for (const r of rows) {
    const ref = cellText(r.ref_number);
    if (!ref) {
      loose.push(r);
      continue;
    }
    const cur = best.get(ref);
    if (!cur || (toNumber(r.amendment_number) ?? 0) >= (toNumber(cur.amendment_number) ?? 0)) {
      best.set(ref, r);
    }
  }
  const out = [...best.values(), ...loose];
  return { rows: out, collapsed: rows.length - out.length };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatNumber(n: number, money: boolean): string {
  if (money) {
    const whole = Math.abs(n) >= 100;
    const s = Math.abs(n).toLocaleString("en-CA", {
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: whole ? 0 : 2,
    });
    return `${n < 0 ? "-" : ""}$${s}`;
  }
  return n.toLocaleString("en-CA", { maximumFractionDigits: 4 });
}
