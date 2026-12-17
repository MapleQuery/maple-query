/**
 * Editing an answer in a notebook, and re-running it, without losing
 * anything.
 *
 * Two rules shape this module:
 *
 * 1. **The answer as returned is never overwritten.** A hand edit is
 *    stored beside it (`editedText`), so provenance stays checkable: the
 *    sources line is computed from the original, auto-charts read the
 *    original tables, and every surface can say "Edited" when the two
 *    differ. "Restore original" is dropping one field.
 * 2. **A re-run is a new version, not a replacement.** The answer on
 *    screen (with its edits) moves into `versions` before the question
 *    runs again, so the earlier answer is one click away and undo of the
 *    re-run is a single history step.
 *
 * Pure functions over stored blocks; the DOM half (turning an edited
 * paragraph back into Markdown) works on a minimal node shape so it can
 * be tested without a browser.
 */

import { parseMarkdownTables } from "./answer-tables";
import type { StoredAnswerVersion, StoredNotebook, StoredNotebookBlockQuery } from "./storage";

// ---------------------------------------------------------------------------
// Edited text
// ---------------------------------------------------------------------------

/** The answer as the notebook shows and exports it. */
export function answerText(b: StoredNotebookBlockQuery): string {
  return b.editedText ?? b.result?.assistantText ?? "";
}

/** The answer as the agent returned it. Sources and charts read this. */
export function originalAnswerText(b: StoredNotebookBlockQuery): string {
  return b.result?.assistantText ?? "";
}

export function isAnswerEdited(b: StoredNotebookBlockQuery): boolean {
  return b.editedText !== undefined && b.editedText !== originalAnswerText(b);
}

/** The block with its answer reading `text`. Editing back to the original
 * clears the mark rather than leaving an "edit" that changes nothing. */
export function withAnswerText(b: StoredNotebookBlockQuery, text: string): StoredNotebookBlockQuery {
  if (text === originalAnswerText(b)) return restoreOriginalAnswer(b);
  return { ...b, editedText: text };
}

export function restoreOriginalAnswer(b: StoredNotebookBlockQuery): StoredNotebookBlockQuery {
  if (b.editedText === undefined) return b;
  const rest = { ...b };
  delete rest.editedText;
  return rest;
}

/** Said wherever an edited answer is shown or exported. */
export const EDITED_LABEL = "Edited";
export const EDITED_NOTE =
  "Edited in this notebook: the wording or figures may differ from the answer as returned from the cited sources.";

/** The note a chart of an answer table carries when that table was
 * edited by hand: the chart keeps the figures as returned. */
export const CHART_FROM_ORIGINAL_NOTE =
  "Drawn from the answer's table as returned; the table was later edited by hand in this notebook.";

/** True when table `index` of the answer reads differently from the
 * answer as returned. */
export function answerTableEdited(b: StoredNotebookBlockQuery, index: number): boolean {
  if (!isAnswerEdited(b)) return false;
  const before = parseMarkdownTables(originalAnswerText(b))[index];
  const after = parseMarkdownTables(answerText(b))[index];
  return (
    JSON.stringify(before ? [before.headers, before.rows] : null) !==
    JSON.stringify(after ? [after.headers, after.rows] : null)
  );
}

// ---------------------------------------------------------------------------
// Chunks: the answer split into separately editable pieces
// ---------------------------------------------------------------------------

export interface AnswerChunk {
  kind: "text" | "table";
  /** Offsets into the Markdown, `[start, end)`. */
  start: number;
  end: number;
  source: string;
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function startsTable(lines: string[], i: number): boolean {
  return lines[i].includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]);
}

/**
 * The answer as paragraphs-and-lists chunks and table chunks, each with
 * its exact place in the source. Editing one chunk splices only that
 * range, so everything the reader did not touch stays byte-for-byte as it
 * was (and an answer nobody edited is never marked as edited).
 */
export function answerChunks(md: string): AnswerChunk[] {
  const lines = md.split("\n");
  const offsets: number[] = [];
  let at = 0;
  for (const l of lines) {
    offsets.push(at);
    at += l.length + 1;
  }
  const chunks: AnswerChunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i += 1;
      continue;
    }
    const startLine = i;
    let kind: AnswerChunk["kind"] = "text";
    if (startsTable(lines, i)) {
      kind = "table";
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) i += 1;
    } else {
      let fenced = false;
      while (i < lines.length) {
        const line = lines[i];
        if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
        else if (!fenced && !line.trim()) break;
        // A table straight after a paragraph, with no blank line between,
        // is still its own chunk.
        else if (!fenced && i > startLine && startsTable(lines, i)) break;
        i += 1;
      }
    }
    const start = offsets[startLine];
    const end = offsets[i - 1] + lines[i - 1].length;
    chunks.push({ kind, start, end, source: md.slice(start, end) });
  }
  return chunks;
}

export function replaceChunk(md: string, chunk: AnswerChunk, next: string): string {
  return md.slice(0, chunk.start) + next + md.slice(chunk.end);
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** Cells of one table row, split on unescaped pipes, as written. */
export function rowCells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") {
      cur += "\\|";
      i += 1;
    } else if (t[i] === "|") {
      out.push(cur.trim());
      cur = "";
    } else cur += t[i];
  }
  out.push(cur.trim());
  return out;
}

export type CellAlign = "left" | "right" | "center" | undefined;

export interface ParsedTable {
  header: string[];
  rows: string[][];
  align: CellAlign[];
}

export function parseTableChunk(source: string): ParsedTable {
  const lines = source.split("\n");
  const header = rowCells(lines[0] ?? "");
  const align: CellAlign[] = rowCells(lines[1] ?? "").map((s) =>
    s.startsWith(":") && s.endsWith(":") ? "center" : s.endsWith(":") ? "right" : s.startsWith(":") ? "left" : undefined,
  );
  const rows = lines
    .slice(2)
    .filter((l) => l.trim())
    .map(rowCells);
  return { header, rows, align };
}

/**
 * The table chunk with one cell rewritten. `row` 0 is the header, 1 the
 * first body row. Only that row's line changes; a pipe typed into a cell
 * is escaped so it cannot split the cell.
 */
export function replaceTableCell(source: string, row: number, col: number, value: string): string {
  const lines = source.split("\n");
  const lineIndex = row === 0 ? 0 : row + 1;
  if (lineIndex >= lines.length) return source;
  const cells = rowCells(lines[lineIndex]);
  while (cells.length <= col) cells.push("");
  cells[col] = value
    .replace(/\s*\n\s*/g, " ")
    .replace(/(^|[^\\])\|/g, "$1\\|")
    .trim();
  lines[lineIndex] = `| ${cells.join(" | ")} |`;
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Versions: re-running keeps the answer it replaces
// ---------------------------------------------------------------------------

/** Number of the answer on screen (1 when the block was never re-run). */
export function answerNumber(b: StoredNotebookBlockQuery): number {
  return b.answerNo ?? 1;
}

export interface VersionInfo {
  n: number;
  total: number;
  prev?: number;
  next?: number;
}

export function versionInfo(b: StoredNotebookBlockQuery): VersionInfo {
  const n = answerNumber(b);
  const all = [n, ...(b.versions ?? []).map((v) => v.n)].sort((x, y) => x - y);
  const i = all.indexOf(n);
  return {
    n,
    total: all.length,
    prev: i > 0 ? all[i - 1] : undefined,
    next: i < all.length - 1 ? all[i + 1] : undefined,
  };
}

function currentVersion(b: StoredNotebookBlockQuery): StoredAnswerVersion | null {
  if (!b.result) return null;
  return {
    n: answerNumber(b),
    question: b.question,
    result: b.result,
    ...(b.editedText !== undefined ? { editedText: b.editedText } : {}),
  };
}

/**
 * The block about to run `question` again: the answer on screen, with
 * its edits, is kept as a version; the new run will be the next number.
 * A block with no answer yet (first run, or a failed one) keeps nothing.
 */
export function beginRerun(b: StoredNotebookBlockQuery, question: string): StoredNotebookBlockQuery {
  const keep = currentVersion(b);
  const versions = keep ? [...(b.versions ?? []), keep] : b.versions;
  const highest = Math.max(answerNumber(b), ...(b.versions ?? []).map((v) => v.n));
  const rest = { ...b };
  delete rest.editedText;
  delete rest.rerun;
  delete rest.rerunNotice;
  return {
    ...rest,
    question,
    state: "running",
    autoRun: undefined,
    result: undefined,
    suggestions: undefined,
    errorMessage: undefined,
    ...(versions?.length ? { versions } : {}),
    answerNo: keep ? highest + 1 : answerNumber(b),
  };
}

/** The block showing answer `n` instead; the one on screen is kept. */
export function showAnswerVersion(b: StoredNotebookBlockQuery, n: number): StoredNotebookBlockQuery {
  const target = b.versions?.find((v) => v.n === n);
  if (!target || b.state === "running") return b;
  const keep = currentVersion(b);
  const versions = [...(b.versions ?? []).filter((v) => v.n !== n), ...(keep ? [keep] : [])].sort((x, y) => x.n - y.n);
  const rest = { ...b };
  delete rest.editedText;
  delete rest.rerunNotice;
  return {
    ...rest,
    question: target.question,
    state: "done",
    errorMessage: undefined,
    result: target.result,
    ...(target.editedText !== undefined ? { editedText: target.editedText } : {}),
    versions,
    answerNo: target.n,
  };
}

// ---------------------------------------------------------------------------
// Re-run beside the answer, not over it
// ---------------------------------------------------------------------------
//
// The rule (agreed by all three notebook auditors):
//
// - The answer on screen stays on screen while the question is asked
//   again. The re-run streams into `rerun`, beside it.
// - Edited answer: the reply waits under it as a *proposed* answer, to
//   compare, use, or dismiss. Nothing the reader wrote moves.
// - Unedited answer: the reply takes its place, the earlier answer is
//   kept as a version, and the block says so ("Go back").
// - A reply word for word the same as the answer on screen (the server's
//   replay cache makes this common) adds nothing: no version, a note.

export type RerunOutcome = "same" | "new" | "proposed" | "stale";

/** The result type a run produces. */
export type AnswerResult = NonNullable<StoredNotebookBlockQuery["result"]>;

/**
 * The block asking `question` again. With no answer to keep (first run,
 * or a failed one) it runs in place; otherwise beside the answer.
 */
export function startRerun(b: StoredNotebookBlockQuery, question: string, id: string): StoredNotebookBlockQuery {
  if (!b.result || b.state !== "done") return beginRerun(b, question);
  const rest = { ...b };
  delete rest.rerunNotice;
  return { ...rest, rerun: { id, question, state: "running" } };
}

/** True when a reply says exactly what the answer already says. */
export function sameAnswer(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return norm(a) === norm(b);
}

/** The re-run's reply becomes the answer; the one on screen, with any
 * edits, is kept as a version. */
function adoptRerun(b: StoredNotebookBlockQuery, question: string, result: AnswerResult): StoredNotebookBlockQuery {
  const previous = answerNumber(b);
  const keep = currentVersion(b);
  const highest = Math.max(previous, ...(b.versions ?? []).map((v) => v.n));
  const rest = { ...b };
  delete rest.editedText;
  delete rest.rerun;
  return {
    ...rest,
    question,
    state: "done",
    errorMessage: undefined,
    result,
    versions: [...(b.versions ?? []), ...(keep ? [keep] : [])],
    answerNo: highest + 1,
    rerunNotice: { kind: "new", previous },
  };
}

/** Where a finished re-run lands; see the rule above. */
export function finishRerun(
  b: StoredNotebookBlockQuery,
  id: string,
  result: AnswerResult,
): { block: StoredNotebookBlockQuery; outcome: RerunOutcome } {
  const run = b.rerun;
  if (!run || run.id !== id || run.state !== "running") return { block: b, outcome: "stale" };
  if (run.question === b.question && sameAnswer(result.assistantText, originalAnswerText(b))) {
    const rest = { ...b };
    delete rest.rerun;
    return { block: { ...rest, rerunNotice: { kind: "same" } }, outcome: "same" };
  }
  if (isAnswerEdited(b)) {
    return { block: { ...b, rerun: { ...run, state: "done", result } }, outcome: "proposed" };
  }
  return { block: adoptRerun(b, run.question, result), outcome: "new" };
}

export function failRerun(b: StoredNotebookBlockQuery, id: string, message: string): StoredNotebookBlockQuery {
  if (!b.rerun || b.rerun.id !== id || b.rerun.state !== "running") return b;
  return { ...b, rerun: { ...b.rerun, state: "error", errorMessage: message } };
}

/** "Use this one": the proposed answer replaces the edited one, which is
 * kept, with its edits, as a version. */
export function acceptProposal(b: StoredNotebookBlockQuery): StoredNotebookBlockQuery {
  if (b.rerun?.state !== "done" || !b.rerun.result) return b;
  return adoptRerun(b, b.rerun.question, b.rerun.result);
}

/** "Dismiss": the proposed (or failed) re-run goes; the answer stays. */
export function dismissRerun(b: StoredNotebookBlockQuery): StoredNotebookBlockQuery {
  if (!b.rerun && !b.rerunNotice) return b;
  const rest = { ...b };
  delete rest.rerun;
  delete rest.rerunNotice;
  return rest;
}

export function clearRerunNotice(b: StoredNotebookBlockQuery): StoredNotebookBlockQuery {
  if (!b.rerunNotice) return b;
  const rest = { ...b };
  delete rest.rerunNotice;
  return rest;
}

/**
 * How many separate places the edited answer differs from the answer as
 * returned: each changed paragraph, list or heading counts once, each
 * changed table cell once. Said by "Restore original" before it discards
 * them.
 */
export function countAnswerEdits(b: StoredNotebookBlockQuery): number {
  if (!isAnswerEdited(b)) return 0;
  const before = answerChunks(originalAnswerText(b));
  const after = answerChunks(answerText(b));
  let n = 0;
  const len = Math.max(before.length, after.length);
  for (let i = 0; i < len; i++) {
    const x = before[i];
    const y = after[i];
    if (!x || !y) {
      n += 1;
      continue;
    }
    if (x.source === y.source) continue;
    if (x.kind === "table" && y.kind === "table") {
      const a = parseTableChunk(x.source);
      const c = parseTableChunk(y.source);
      const rows = [a.header, ...a.rows];
      const rows2 = [c.header, ...c.rows];
      for (let r = 0; r < Math.max(rows.length, rows2.length); r++) {
        const w = Math.max(rows[r]?.length ?? 0, rows2[r]?.length ?? 0);
        for (let col = 0; col < w; col++) if ((rows[r]?.[col] ?? "") !== (rows2[r]?.[col] ?? "")) n += 1;
      }
    } else n += 1;
  }
  return Math.max(1, n);
}

export const INTERRUPTED_MESSAGE = "This run was interrupted";

/**
 * A run cut off by a reload has no stream left to finish it. Shown as
 * "This run was interrupted · Try again" (with any earlier answer still
 * on screen) rather than a spinner that never stops, or the browser's
 * "TypeError: network error". Not written back: the next edit saves it.
 */
export function settleInterruptedRuns(nb: StoredNotebook): StoredNotebook {
  const stuck = (b: StoredNotebook["blocks"][number]) =>
    b.type === "query" && (b.state === "running" || b.rerun?.state === "running");
  if (!nb.blocks.some(stuck)) return nb;
  return {
    ...nb,
    blocks: nb.blocks.map((b) => {
      if (b.type !== "query" || !stuck(b)) return b;
      if (b.state === "running") return { ...b, state: "error", errorMessage: INTERRUPTED_MESSAGE };
      return { ...b, rerun: { ...b.rerun!, state: "error", errorMessage: INTERRUPTED_MESSAGE } };
    }),
  };
}

/** A run's error as a reader should see it: a dropped connection is an
 * interruption, not a "TypeError". */
export function readableRunError(message: string | undefined): string {
  if (!message) return "The question could not be answered.";
  if (message === INTERRUPTED_MESSAGE) return message;
  if (/network|failed to fetch|load failed|stream closed|aborted|TypeError/i.test(message)) return INTERRUPTED_MESSAGE;
  return message;
}

// ---------------------------------------------------------------------------
// DOM → Markdown, for an edited paragraph, heading, list or cell
// ---------------------------------------------------------------------------

/** The part of a DOM node this needs; real DOM nodes satisfy it. */
export interface MdNode {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<MdNode>;
  getAttribute?: (name: string) => string | null;
}

const ELEMENT = 1;
const TEXT = 3;

function kids(n: MdNode): MdNode[] {
  return Array.from(n.childNodes);
}

function wrap(marker: string, inner: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  if (!m || !m[2]) return inner;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

function inlineOf(c: MdNode): string {
  if (c.nodeType === TEXT) return (c.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s*\n\s*/g, " ");
  if (c.nodeType !== ELEMENT) return "";
  // Controls drawn inside an editable (a link's "open" arrow) are not
  // part of the text.
  if (c.getAttribute?.("data-md-skip") != null) return "";
  const tag = c.nodeName.toUpperCase();
  if (tag === "STRONG" || tag === "B") return wrap("**", inlineMarkdown(c));
  if (tag === "EM" || tag === "I") return wrap("*", inlineMarkdown(c));
  if (tag === "DEL" || tag === "S") return wrap("~~", inlineMarkdown(c));
  if (tag === "CODE") return c.textContent ? `\`${c.textContent}\`` : "";
  if (tag === "BR") return "  \n";
  if (tag === "A") {
    const label = inlineMarkdown(c);
    const href = c.getAttribute?.("href");
    return href && label.trim() ? `[${label}](${href})` : label;
  }
  if (tag === "IMG") {
    const src = c.getAttribute?.("src");
    return src ? `![${c.getAttribute?.("alt") ?? ""}](${src})` : "";
  }
  // A large figure shown in words ("$35.5 billion"): unless it was
  // retyped, the answer keeps the exact figure it was shown for.
  if (tag === "ABBR" && c.getAttribute?.("data-exact")) {
    return c.textContent === c.getAttribute("data-display") ? (c.getAttribute("data-exact") ?? "") : (c.textContent ?? "");
  }
  if (tag === "SPAN" && c.getAttribute?.("style")) {
    return `<span style="${c.getAttribute("style")}">${inlineMarkdown(c)}</span>`;
  }
  return inlineMarkdown(c);
}

/** Inline content back to Markdown: text, bold, italics, code, links. */
export function inlineMarkdown(node: MdNode): string {
  return kids(node).map(inlineOf).join("");
}

function listMarkdown(list: MdNode, depth: number): string {
  const ordered = list.nodeName.toUpperCase() === "OL";
  const start = Number(list.getAttribute?.("start") ?? "1") || 1;
  const items = kids(list).filter((c) => c.nodeType === ELEMENT && c.nodeName.toUpperCase() === "LI");
  const indent = "   ".repeat(depth);
  return items
    .map((li, i) => {
      const marker = ordered ? `${start + i}.` : "-";
      const nested: string[] = [];
      const text: string[] = [];
      for (const c of kids(li)) {
        const tag = c.nodeType === ELEMENT ? c.nodeName.toUpperCase() : "";
        if (tag === "UL" || tag === "OL") nested.push(listMarkdown(c, depth + 1));
        else if (tag === "P") text.push(inlineMarkdown(c));
        else text.push(inlineOf(c));
      }
      const line = `${indent}${marker} ${text.join(" ").replace(/[ \t]+/g, " ").trim()}`;
      return [line, ...nested].join("\n");
    })
    .join("\n");
}

/** A chunk's rendered blocks back to Markdown. */
export function blockMarkdown(root: MdNode): string {
  const parts: string[] = [];
  for (const c of kids(root)) {
    if (c.nodeType === TEXT) {
      const t = (c.textContent ?? "").trim();
      if (t) parts.push(t);
      continue;
    }
    if (c.nodeType !== ELEMENT) continue;
    const tag = c.nodeName.toUpperCase();
    const h = /^H([1-6])$/.exec(tag);
    if (h) parts.push(`${"#".repeat(Number(h[1]))} ${inlineMarkdown(c).trim()}`);
    else if (tag === "P") parts.push(inlineMarkdown(c).trim());
    else if (tag === "UL" || tag === "OL") parts.push(listMarkdown(c, 0));
    else if (tag === "BLOCKQUOTE")
      parts.push(
        blockMarkdown(c)
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n"),
      );
    else if (tag === "PRE") parts.push(`\`\`\`\n${(c.textContent ?? "").replace(/\n$/, "")}\n\`\`\``);
    else if (tag === "HR") parts.push("---");
    else if (tag === "DIV") parts.push(blockMarkdown(c));
    else parts.push(inlineOf(c).trim());
  }
  return parts.filter((p) => p !== "").join("\n\n");
}
