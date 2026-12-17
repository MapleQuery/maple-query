/**
 * Sections: a question and the charts drawn from it, as one unit.
 *
 * The stored notebook stays a flat list of blocks (the shape the
 * accounts work stores as one jsonb document). A section is read from
 * it: a question block plus the chart blocks straight after it whose
 * `sourceBlockId` is that question and which were not detached. Moving,
 * hiding, duplicating or removing the question does all of them; moving
 * one of its charts moves the section. "Detach from question" sets
 * `detached` and the chart becomes a block of its own.
 *
 * Every function is pure and returns a new block array (or null when
 * the change would do nothing), so each is one undo step.
 */

import type { StoredNotebookBlock, StoredNotebookBlockChart, StoredNotebookBlockQuery } from "./storage";

/** A run of blocks that moves as one: `[start, end)`. */
export interface Unit {
  start: number;
  end: number;
}

function attachedTo(b: StoredNotebookBlock | undefined, questionId: string): b is StoredNotebookBlockChart {
  return !!b && b.type === "chart" && b.sourceBlockId === questionId && !b.detached;
}

/** The notebook cut into units: each section, and every other block alone. */
export function units(blocks: StoredNotebookBlock[]): Unit[] {
  const out: Unit[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    let j = i + 1;
    if (b.type === "query") while (attachedTo(blocks[j], b.id)) j += 1;
    out.push({ start: i, end: j });
    i = j;
  }
  return out;
}

/** The unit holding block `index`. */
export function unitAt(blocks: StoredNotebookBlock[], index: number): Unit | null {
  return units(blocks).find((u) => index >= u.start && index < u.end) ?? null;
}

/** True when block `index` is a chart inside its question's section. */
export function inSection(blocks: StoredNotebookBlock[], index: number): boolean {
  const u = unitAt(blocks, index);
  return !!u && u.end - u.start > 1 && index > u.start;
}

/** The charts in the section a question heads. */
export function sectionCharts(blocks: StoredNotebookBlock[], index: number): StoredNotebookBlockChart[] {
  const u = unitAt(blocks, index);
  if (!u || u.start !== index) return [];
  return blocks.slice(u.start + 1, u.end) as StoredNotebookBlockChart[];
}

/** Move the unit holding `index` one unit up (-1) or down (+1). */
export function moveUnit(blocks: StoredNotebookBlock[], index: number, dir: -1 | 1): StoredNotebookBlock[] | null {
  const all = units(blocks);
  const k = all.findIndex((u) => index >= u.start && index < u.end);
  const other = all[k + dir];
  if (k === -1 || !other) return null;
  const me = all[k];
  const [first, second] = dir === -1 ? [me, other] : [other, me];
  return [
    ...blocks.slice(0, Math.min(me.start, other.start)),
    ...blocks.slice(first.start, first.end),
    ...blocks.slice(second.start, second.end),
    ...blocks.slice(Math.max(me.end, other.end)),
  ];
}

/** The unit boundary nearest `at` (a gap between blocks, 0..n): a drop
 * never lands between a question and its charts. */
export function snapToBoundary(blocks: StoredNotebookBlock[], at: number): number {
  for (const u of units(blocks)) {
    if (at > u.start && at < u.end) return at - u.start <= u.end - at ? u.start : u.end;
  }
  return Math.max(0, Math.min(blocks.length, at));
}

/** Move the unit holding `index` to the gap `at` (before the move). */
export function moveUnitTo(blocks: StoredNotebookBlock[], index: number, at: number): StoredNotebookBlock[] | null {
  const u = unitAt(blocks, index);
  if (!u) return null;
  const target = snapToBoundary(blocks, at);
  if (target >= u.start && target <= u.end) return null;
  const moving = blocks.slice(u.start, u.end);
  const rest = [...blocks.slice(0, u.start), ...blocks.slice(u.end)];
  const insertAt = target > u.end ? target - (u.end - u.start) : target;
  return [...rest.slice(0, insertAt), ...moving, ...rest.slice(insertAt)];
}

/** A copy of one block with a new id. A question keeps its answer, edits
 * and versions, but not a run in flight. */
export function copyBlock(b: StoredNotebookBlock, newId: () => string): StoredNotebookBlock {
  if (b.type !== "query") return { ...b, id: newId() };
  const copy: StoredNotebookBlockQuery = {
    ...b,
    id: newId(),
    conversationId: newId(),
    autoRun: undefined,
    rerun: undefined,
    rerunNotice: undefined,
  };
  // A copy of a question mid-run has no stream feeding it.
  if (b.state === "running") copy.state = "idle";
  return copy;
}

/**
 * Duplicate the block at `index` just after it. A question brings its
 * section: the copied charts draw from the copied question. A chart is
 * copied alone (and stays in its section).
 */
export function duplicateUnit(
  blocks: StoredNotebookBlock[],
  index: number,
  newId: () => string,
): { blocks: StoredNotebookBlock[]; firstId: string } | null {
  const b = blocks[index];
  if (!b) return null;
  if (b.type !== "query") {
    const copy = copyBlock(b, newId);
    return { blocks: [...blocks.slice(0, index + 1), copy, ...blocks.slice(index + 1)], firstId: copy.id };
  }
  const u = unitAt(blocks, index)!;
  const q = copyBlock(b, newId);
  const charts = blocks.slice(u.start + 1, u.end).map((c) => ({ ...copyBlock(c, newId), sourceBlockId: q.id }) as StoredNotebookBlock);
  return { blocks: [...blocks.slice(0, u.end), q, ...charts, ...blocks.slice(u.end)], firstId: q.id };
}

/** Remove the block at `index`; a question takes its section with it. */
export function removeUnit(blocks: StoredNotebookBlock[], index: number): { blocks: StoredNotebookBlock[]; removed: StoredNotebookBlock[] } | null {
  const b = blocks[index];
  if (!b) return null;
  const u = b.type === "query" ? unitAt(blocks, index)! : { start: index, end: index + 1 };
  return { blocks: [...blocks.slice(0, u.start), ...blocks.slice(u.end)], removed: blocks.slice(u.start, u.end) };
}

/** Keep the block at `index` out of the export, or put it back. A
 * question does its whole section; a chart only itself. */
export function toggleUnitHidden(blocks: StoredNotebookBlock[], index: number): StoredNotebookBlock[] | null {
  const b = blocks[index];
  if (!b) return null;
  const hidden = !b.hidden;
  const u = b.type === "query" ? unitAt(blocks, index)! : { start: index, end: index + 1 };
  return blocks.map((x, i) => (i >= u.start && i < u.end ? { ...x, hidden } : x));
}

/** "Detach from question": the chart becomes its own block, placed just
 * after the section so the charts after it stay in it. */
export function detachChart(blocks: StoredNotebookBlock[], chartId: string): StoredNotebookBlock[] | null {
  const index = blocks.findIndex((b) => b.id === chartId);
  const chart = blocks[index];
  if (!chart || chart.type !== "chart" || chart.detached) return null;
  const u = unitAt(blocks, index);
  const detached: StoredNotebookBlockChart = { ...chart, detached: true };
  if (!u || u.end - u.start === 1) return blocks.map((b, i) => (i === index ? detached : b));
  const rest = [...blocks.slice(0, index), ...blocks.slice(index + 1)];
  const at = u.end - 1;
  return [...rest.slice(0, at), detached, ...rest.slice(at)];
}

/** "Attach to question": back under its question, after the section's charts. */
export function attachChart(blocks: StoredNotebookBlock[], chartId: string): StoredNotebookBlock[] | null {
  const index = blocks.findIndex((b) => b.id === chartId);
  const chart = blocks[index];
  if (!chart || chart.type !== "chart") return null;
  const qIndex = blocks.findIndex((b) => b.id === chart.sourceBlockId);
  if (qIndex === -1) return null;
  const attached = { ...chart } as StoredNotebookBlockChart;
  delete attached.detached;
  const rest = [...blocks.slice(0, index), ...blocks.slice(index + 1)];
  const q = rest.findIndex((b) => b.id === chart.sourceBlockId);
  const u = unitAt(rest, q)!;
  return [...rest.slice(0, u.end), attached, ...rest.slice(u.end)];
}
