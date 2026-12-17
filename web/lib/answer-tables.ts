/**
 * Tables an answer prints, read back as data.
 *
 * Answers often end in a small Markdown table ("Rank | Department |
 * Travel spending"). It is the answer's own statement of what matters:
 * which rows, which measure, in which order. Two things use it:
 *
 * - the auto-chart planner (`lib/chart-plan.ts`) reads it to decide what
 *   a chart of the tool's rows should show, then draws the *tool's*
 *   numbers, never the transcribed ones;
 * - "Add chart" offers it as a table a person can chart by hand, cited to
 *   the sources the answer cites.
 *
 * Cells are parsed as written: "$97.524M" is 97,524,000, "6.62%" is 6.62,
 * "(570)" is -570, "—" is no value. Nothing is rounded or recomputed.
 */

import type { Unit } from "./number-format";
import type { ResultDataset } from "./datasets";
import { columnMagnitude, stripMagnitude } from "./fields";

export interface AnswerTable {
  headers: string[];
  rows: string[][];
  /** 1-based line of the header row in the Markdown, as remark counts. */
  line?: number;
}

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((c) => c.trim());
}

/** Strip inline Markdown: bold, italics, code, links. */
export function plainCell(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .trim();
}

/** Every GFM table in a Markdown string, in order. */
export function parseMarkdownTables(markdown: string): AnswerTable[] {
  const lines = markdown.split("\n");
  const out: AnswerTable[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes("|") || !SEPARATOR.test(lines[i + 1])) continue;
    const headers = cells(lines[i]).map(plainCell);
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].includes("|") && lines[j].trim(); j++) {
      const row = cells(lines[j]).map(plainCell);
      while (row.length < headers.length) row.push("");
      rows.push(row.slice(0, headers.length));
    }
    if (headers.length >= 2 && rows.length > 0) out.push({ headers, rows, line: i + 1 });
    i = j - 1;
  }
  return out;
}

const MAGNITUDE: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  millions: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  billions: 1e9,
  t: 1e12,
  trillion: 1e12,
};

export interface ParsedCell {
  value: number | null;
  unit?: Unit;
  /** The cell wrote its own magnitude ("$1.2M"). */
  scaled?: boolean;
}

/**
 * "$97.524M" → 97,524,000 (cad); "$3,747,243.03" → 3,747,243.03;
 * "6.62%" → 6.62 (percent); "(570)" → -570; "1.2 billion" → 1.2e9;
 * "—", "n/a", "" → null. Anything else that is not a number is null.
 */
export function parseCellNumber(text: string): ParsedCell {
  const t = plainCell(text).replace(/\u2212/g, "-");
  if (!t || /^(—|–|-|n\/?a|x|\.\.|\.\.\.)$/i.test(t)) return { value: null };
  const negative = /^\(.*\)$/.test(t) || /^-/.test(t.replace(/^\$/, ""));
  const m = /^\(?\s*-?\s*(\$|C\$|CA\$)?\s*-?\s*([0-9][0-9,]*(?:\.\d+)?|\.\d+)\s*(%|k|m|mn|b|bn|t|thousand|millions?|billions?|trillion)?\s*\)?$/i.exec(
    t.replace(/\s+(CAD|dollars)$/i, ""),
  );
  if (!m) return { value: null };
  let n = Number(m[2].replace(/,/g, ""));
  if (!Number.isFinite(n)) return { value: null };
  const suffix = (m[3] ?? "").toLowerCase();
  if (suffix && suffix !== "%") n *= MAGNITUDE[suffix] ?? 1;
  if (negative) n = -Math.abs(n);
  const unit: Unit | undefined = suffix === "%" ? "percent" : m[1] || /dollars|CAD/i.test(t) ? "cad" : undefined;
  return { value: n, unit, scaled: !!suffix && suffix !== "%" };
}

export interface TableColumn {
  key: string;
  header: string;
  numeric: boolean;
  unit: Unit;
  /** "Rank", "#": an ordinal, never a measure. */
  ordinal: boolean;
  /** Base units per written unit, from the header: "Estimates ($000)" is 1000. */
  scale: number;
}

/** Each column's kind: numeric when most cells parse, with the unit most cells carry. */
export function tableColumns(t: AnswerTable): TableColumn[] {
  return t.headers.map((header, c) => {
    const values = t.rows.map((r) => r[c] ?? "").filter((v) => plainCell(v) !== "");
    const parsed = values.map(parseCellNumber);
    const numericCount = parsed.filter((p) => p.value !== null).length;
    const numeric = values.length > 0 && numericCount / values.length >= 0.8;
    const units = parsed.map((p) => p.unit).filter(Boolean) as Unit[];
    const unit: Unit = units.filter((u) => u === "cad").length > units.length / 2 && units.length > 0
      ? "cad"
      : units.filter((u) => u === "percent").length > units.length / 2 && units.length > 0
        ? "percent"
        : "number";
    const ordinal = /^(rank|#|no\.?|position)$/i.test(header.trim());
    const mag = columnMagnitude(header);
    return {
      key: `c${c}`,
      header,
      numeric,
      unit: mag.money && unit === "number" ? "cad" : unit,
      ordinal,
      scale: mag.scale,
    };
  });
}

/**
 * An answer table as a dataset a chart can draw, cited to what the
 * answer cites. Its id is `answer:<n>`, resolved from the block's answer
 * text each time it is read, so it is never stored twice.
 */
export function answerTableDataset(
  t: AnswerTable,
  n: number,
  citation: { title: string; url?: string; source?: string } | undefined,
): ResultDataset | null {
  const cols = tableColumns(t);
  if (!cols.some((c) => c.numeric && !c.ordinal)) return null;
  const units: Record<string, Unit> = {};
  const labels: Record<string, string> = {};
  // An ordinal ("Rank") is the answer's ordering, not a quantity; it is
  // dropped rather than offered as something to chart.
  const kept = cols.filter((c) => !c.ordinal);
  for (const c of kept) {
    // "Estimates ($000)" is drawn in dollars, so the label drops the "($000)".
    labels[c.key] = c.scale !== 1 ? stripMagnitude(c.header) || c.header : c.header;
    if (c.numeric) units[c.key] = c.unit;
  }
  const rows = t.rows.map((r) => {
    const row: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      if (c.ordinal) return;
      if (!c.numeric) {
        row[c.key] = plainCell(r[i] ?? "");
        return;
      }
      const p = parseCellNumber(r[i] ?? "");
      // "1,281" under "($000)" is $1,281,000; "$1.281 million" says so itself.
      row[c.key] = p.value === null ? null : p.scaled ? p.value : p.value * c.scale;
    });
    return row;
  });
  return {
    id: `answer:${n}`,
    source: "answer",
    title: citation?.title ?? "Table in the answer",
    label: `Table ${n + 1} in the answer`,
    url: citation?.url,
    rows,
    units,
    labels,
  };
}
