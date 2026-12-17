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
  // A share snapshot (or a copy of one) carries no original text: its
  // mark travels with it, and an edit made in a copy still counts.
  if (b.shared && b.shared.edited) return true;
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

/**
 * What became of table `index` of the answer as returned: still there
 * word for word (wherever it now sits), edited, or removed. Tables are
 * matched by content, so deleting the first table does not make the
 * second look edited.
 */
export function answerTableState(b: StoredNotebookBlockQuery, index: number): "same" | "edited" | "removed" {
  if (!isAnswerEdited(b)) return "same";
  const all = parseMarkdownTables(originalAnswerText(b));
  const before = all[index];
  if (!before) return "same";
  const after = parseMarkdownTables(answerText(b));
  const key = (t: { headers: string[]; rows: unknown }) => JSON.stringify([t.headers, t.rows]);
  if (after.some((t) => key(t) === key(before))) return "same";
  if (after.some((t) => JSON.stringify(t.headers) === JSON.stringify(before.headers))) return "edited";
  return after.length < all.length ? "removed" : "edited";
}

/** True when table `index` is still in the answer but reads differently
 * from the answer as returned. A table deleted from the answer (to keep
 * only its chart) is not "edited": the chart shows its figures as
 * returned and nothing on the page disagrees with it. */
export function answerTableEdited(b: StoredNotebookBlockQuery, index: number): boolean {
  return answerTableState(b, index) === "edited";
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

/** The chunk at `index` if it still reads `source`; otherwise the first
 * chunk that does (the answer may have changed under a stale index). */
export function findChunk(md: string, index: number, source: string): { chunk: AnswerChunk; index: number } | null {
  const chunks = answerChunks(md);
  if (chunks[index]?.source === source) return { chunk: chunks[index], index };
  const i = chunks.findIndex((c) => c.source === source);
  return i === -1 ? null : { chunk: chunks[i], index: i };
}

/** The Markdown with one chunk taken out, and the blank lines around it
 * closed up. */
export function removeChunkText(md: string, chunk: AnswerChunk): string {
  const before = md.slice(0, chunk.start).replace(/\s+$/, "");
  const after = md.slice(chunk.end).replace(/^\s+/, "");
  return before && after ? `${before}\n\n${after}` : before || after;
}

/**
 * Backspace at the start of chunk `index`: its text (as now edited,
 * `current`) joins the end of the chunk before it, as one paragraph,
 * heading or list item. Null when there is no text chunk before it (a
 * table, or the start of the answer).
 */
export function mergeChunkBackward(
  md: string,
  index: number,
  current: string,
): { text: string; merged: string; previous: AnswerChunk; space: boolean } | null {
  const chunks = answerChunks(md);
  const prev = chunks[index - 1];
  const cur = chunks[index];
  if (!prev || !cur || prev.kind !== "text") return null;
  // A heading or list marker on the merged text goes: it becomes part
  // of the line it joins.
  const tail = current.replace(/^\s+/, "").replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, "");
  const head = prev.source.replace(/\s+$/, "");
  // The paragraph break was the only thing between the two sentences:
  // one space keeps them apart ("match. A new…", not "match.A new…").
  // Whitespace either side already had is folded into that one space.
  const space = head !== "" && tail !== "";
  const merged = head + (space ? " " : "") + tail;
  return { text: md.slice(0, prev.start) + merged + md.slice(cur.end), merged, previous: prev, space };
}

// ---------------------------------------------------------------------------
// Parts of an answer kept out of the export
// ---------------------------------------------------------------------------
//
// "Keep out of the export" on one paragraph, list or table of an answer.
// Not an edit: the words stay as they are (and the answer is not marked
// Edited); the part is dimmed on screen and left out of every export.
// Stored by the chunk's Markdown, so it survives edits elsewhere; an
// edit to the hidden chunk itself carries the mark over (`remapHidden`).

const chunkKey = (source: string) => source.trim();

export function isChunkHidden(b: StoredNotebookBlockQuery, source: string): boolean {
  return (b.hiddenChunks ?? []).includes(chunkKey(source));
}

function withHidden(b: StoredNotebookBlockQuery, list: string[]): StoredNotebookBlockQuery {
  const next = { ...b };
  const unique = [...new Set(list)];
  if (unique.length > 0) next.hiddenChunks = unique;
  else delete next.hiddenChunks;
  return next;
}

export function toggleChunkHidden(b: StoredNotebookBlockQuery, source: string): StoredNotebookBlockQuery {
  const key = chunkKey(source);
  const list = b.hiddenChunks ?? [];
  return withHidden(b, list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);
}

/** After chunk `from` was rewritten as `to` (one chunk, or several when
 * Enter split it), a hidden mark on it moves to what replaced it. */
export function remapHidden(b: StoredNotebookBlockQuery, from: string, to: string[]): StoredNotebookBlockQuery {
  const key = chunkKey(from);
  if (!(b.hiddenChunks ?? []).includes(key)) return b;
  return withHidden(b, [...(b.hiddenChunks ?? []).filter((k) => k !== key), ...to.map(chunkKey).filter(Boolean)]);
}

/** Parts of the answer on screen that are kept out of the export. */
export function hiddenChunkCount(b: StoredNotebookBlockQuery): number {
  if (!b.hiddenChunks?.length) return 0;
  const hidden = new Set(b.hiddenChunks);
  return answerChunks(answerText(b)).filter((c) => hidden.has(chunkKey(c.source))).length;
}

/** The answer as every export prints it: the answer shown, without the
 * parts kept out of the export. */
export function exportAnswerText(b: StoredNotebookBlockQuery): string {
  const text = answerText(b);
  if (!b.hiddenChunks?.length) return text;
  const hidden = new Set(b.hiddenChunks);
  return answerChunks(text)
    .filter((c) => !hidden.has(chunkKey(c.source)))
    .map((c) => c.source)
    .join("\n\n");
}

/** "Delete" on one part of the answer: an edit (the answer is marked
 * Edited and Restore original brings it back). */
export function removeAnswerChunk(b: StoredNotebookBlockQuery, index: number, source: string): StoredNotebookBlockQuery {
  const text = answerText(b);
  const found = findChunk(text, index, source);
  if (!found) return b;
  const next = withAnswerText(b, removeChunkText(text, found.chunk));
  return isChunkHidden(next, source) ? toggleChunkHidden(next, source) : next;
}

/** Which table of the answer as returned each table on screen is, by
 * content (a deleted table must not shift "Chart this table" onto the
 * next one). */
export function originalTableIndexes(shown: string, original: string): number[] {
  const before = parseMarkdownTables(original);
  const used = new Set<number>();
  const same = (a: { headers: string[] }, b: { headers: string[] }) => JSON.stringify(a.headers) === JSON.stringify(b.headers);
  return parseMarkdownTables(shown).map((t, i) => {
    const exact = before.findIndex((o, j) => !used.has(j) && same(o, t) && JSON.stringify(o.rows) === JSON.stringify(t.rows));
    const byHead = exact !== -1 ? exact : before.findIndex((o, j) => !used.has(j) && same(o, t));
    const j = byHead !== -1 ? byHead : i < before.length && !used.has(i) ? i : -1;
    if (j !== -1) used.add(j);
    return j;
  });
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
    ...(b.hiddenChunks?.length ? { hiddenChunks: b.hiddenChunks } : {}),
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
  delete rest.hiddenChunks;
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
  delete rest.hiddenChunks;
  delete rest.rerunNotice;
  return {
    ...rest,
    question: target.question,
    state: "done",
    errorMessage: undefined,
    result: target.result,
    ...(target.editedText !== undefined ? { editedText: target.editedText } : {}),
    ...(target.hiddenChunks?.length ? { hiddenChunks: target.hiddenChunks } : {}),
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
  delete rest.hiddenChunks;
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
  if (tag === "SPAN" || tag === "FONT") {
    // Only the prose vocabulary's colour and size survive (see
    // `lib/prose.ts`); a span the browser made while editing (merging
    // a heading into a paragraph styles it inline) is unwrapped.
    const style = proseStyle(c.getAttribute?.("data-prose-style") ?? c.getAttribute?.("style") ?? "");
    const inner = inlineMarkdown(c);
    return style && inner ? `<span style="${style}">${inner}</span>` : inner;
  }
  return inlineMarkdown(c);
}

const PROSE_COLOR = /(?:^|;)\s*color:\s*(#[0-9a-f]{6})\s*(?:;|$)/i;
const PROSE_SIZE = /(?:^|;)\s*font-size:\s*(\d+(?:\.\d+)?em)\s*(?:;|$)/i;

/** A span's style as the prose vocabulary writes it, or "" when it holds
 * nothing the vocabulary has a word for. */
export function proseStyle(style: string): string {
  const out: string[] = [];
  const color = PROSE_COLOR.exec(style);
  if (color) out.push(`color:${color[1]}`);
  const size = PROSE_SIZE.exec(style);
  if (size && size[1] !== "1em") out.push(`font-size:${size[1]}`);
  return out.join(";");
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
  let n = 0;
  return items
    .map((li) => {
      const nested: string[] = [];
      const text: string[] = [];
      for (const c of kids(li)) {
        const tag = c.nodeType === ELEMENT ? c.nodeName.toUpperCase() : "";
        if (tag === "UL" || tag === "OL") nested.push(listMarkdown(c, depth + 1));
        else if (tag === "P") text.push(inlineMarkdown(c));
        else text.push(inlineOf(c));
      }
      const body = text.join(" ").replace(/(?: {2}\n)+\s*$/, "").replace(/[ \t]+/g, " ").trim();
      // An item left empty (Enter on the last item, then away) is dropped.
      if (!body && nested.length === 0) return "";
      const marker = ordered ? `${start + n}.` : "-";
      n += 1;
      return [`${indent}${marker} ${body}`, ...nested].join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

/** Elements that sit inside a line of text, not on a line of their own. */
const INLINE_TAGS = new Set(["STRONG", "B", "EM", "I", "DEL", "S", "STRIKE", "CODE", "BR", "A", "IMG", "ABBR", "SPAN", "FONT", "U", "MARK", "SMALL", "SUB", "SUP", "KBD"]);

function tableMarkdown(table: MdNode): string {
  const rows: MdNode[] = [];
  const walk = (n: MdNode) => {
    for (const c of kids(n)) {
      if (c.nodeType !== ELEMENT) continue;
      const tag = c.nodeName.toUpperCase();
      if (tag === "TR") rows.push(c);
      else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") walk(c);
    }
  };
  walk(table);
  if (rows.length === 0) return "";
  const cells = (tr: MdNode) =>
    kids(tr)
      .filter((c) => c.nodeType === ELEMENT && /^T[HD]$/i.test(c.nodeName))
      .map((c) => inlineMarkdown(c).replace(/\s*\n\s*/g, " ").replace(/(^|[^\\])\|/g, "$1\\|").trim());
  const head = cells(rows[0]);
  const line = (r: string[]) => `| ${r.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.slice(1).map((r) => line(cells(r)))].join("\n");
}

/**
 * A chunk's (or a text block's) rendered blocks back to Markdown.
 *
 * Text and inline elements next to each other are one paragraph, as a
 * browser leaves them when typing into an empty editable; each
 * paragraph, heading, list, quote, code block and table is one block,
 * separated by a blank line.
 */
export function blockMarkdown(root: MdNode): string {
  const parts: string[] = [];
  let line: MdNode[] = [];
  const flush = () => {
    const t = line
      .map(inlineOf)
      .join("")
      .replace(/(?: {2}\n)+\s*$/, "")
      .trim();
    if (t) parts.push(t);
    line = [];
  };
  for (const c of kids(root)) {
    if (c.nodeType === TEXT || (c.nodeType === ELEMENT && INLINE_TAGS.has(c.nodeName.toUpperCase()))) {
      line.push(c);
      continue;
    }
    if (c.nodeType !== ELEMENT) continue;
    flush();
    const tag = c.nodeName.toUpperCase();
    if (c.getAttribute?.("data-md-skip") != null) continue;
    const h = /^H([1-6])$/.exec(tag);
    if (h) {
      const text = inlineMarkdown(c).replace(/(?: {2}\n)+\s*$/, "").trim();
      if (text) parts.push(`${"#".repeat(Number(h[1]))} ${text}`);
    } else if (tag === "P") parts.push(inlineMarkdown(c).replace(/(?: {2}\n)+\s*$/, "").trim());
    else if (tag === "UL" || tag === "OL") parts.push(listMarkdown(c, 0));
    else if (tag === "TABLE") parts.push(tableMarkdown(c));
    else if (tag === "BLOCKQUOTE")
      parts.push(
        blockMarkdown(c)
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n"),
      );
    else if (tag === "PRE") parts.push(`\`\`\`\n${(c.textContent ?? "").replace(/\n$/, "")}\n\`\`\``);
    else if (tag === "HR") parts.push("---");
    else parts.push(blockMarkdown(c));
  }
  flush();
  return parts.filter((p) => p !== "").join("\n\n");
}
