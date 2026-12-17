// The notebook's safety rules: a re-run never moves an edited answer,
// undo survives reloads, Esc cancels, and a stale tab never overwrites.
import { test } from "node:test";
import assert from "node:assert/strict";
import { landed } from "./fixtures";
import {
  acceptProposal,
  answerChunks,
  answerText,
  blockMarkdown,
  countAnswerEdits,
  dismissRerun,
  failRerun,
  finishRerun,
  INTERRUPTED_MESSAGE,
  isAnswerEdited,
  originalAnswerText,
  readableRunError,
  replaceChunk,
  replaceTableCell,
  settleInterruptedRuns,
  showAnswerVersion,
  startRerun,
  versionInfo,
  withAnswerText,
  type AnswerResult,
  type MdNode,
} from "../lib/answer-edit";
import {
  decodeHistory,
  encodeHistory,
  EMPTY_HISTORY,
  HISTORY_LIMIT,
  historyKey,
  isStaleWrite,
  loadHistory,
  pushStep,
  redoStep,
  saveHistory,
  undoStep,
  type History,
  type KeyValueStore,
} from "../lib/notebook-history";
import { editSession } from "../lib/edit-session";
import type { StoredNotebook, StoredNotebookBlock, StoredNotebookBlockQuery } from "../lib/storage";

function question(name = "spending"): StoredNotebookBlockQuery {
  return landed(name).blocks[0] as StoredNotebookBlockQuery;
}

function notebook(blocks: StoredNotebookBlock[], updatedAt = "2026-12-17T00:00:00.000Z"): StoredNotebook {
  return { id: "nb-safe", title: "Safety", createdAt: "2026-12-17T00:00:00.000Z", updatedAt, blocks };
}

/** The same answer, word for word: what the server replay cache sends. */
function replay(q: StoredNotebookBlockQuery): AnswerResult {
  return { ...q.result!, assistantText: `${q.result!.assistantText}\n` };
}

function fresh(q: StoredNotebookBlockQuery, text = "A different answer, with 12% this time."): AnswerResult {
  return { ...q.result!, assistantText: text };
}

function editFirstParagraph(q: StoredNotebookBlockQuery, text = "My own sentence."): StoredNotebookBlockQuery {
  const md = answerText(q);
  const chunk = answerChunks(md).find((c) => c.kind === "text")!;
  return withAnswerText(q, replaceChunk(md, chunk, text));
}

/** As stored: JSON has no `undefined`. */
const json = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

class MemoryStore implements KeyValueStore {
  map = new Map<string, string>();
  limit = Infinity;
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (v.length > this.limit) throw new Error("QuotaExceededError");
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Re-run rules
// ---------------------------------------------------------------------------

test("re-run of an edited answer keeps it on screen and proposes the reply", () => {
  const edited = editFirstParagraph(question());
  const running = startRerun(edited, edited.question, "r1");
  // While it runs, the edited answer is still the answer.
  assert.equal(running.state, "done");
  assert.equal(answerText(running), answerText(edited));
  assert.equal(running.rerun?.state, "running");

  const { block, outcome } = finishRerun(running, "r1", fresh(edited));
  assert.equal(outcome, "proposed");
  assert.equal(answerText(block), answerText(edited), "the edits did not move");
  assert.ok(isAnswerEdited(block));
  assert.equal(versionInfo(block).total, 1, "nothing is a version until chosen");
  assert.equal(block.rerun?.result?.assistantText, "A different answer, with 12% this time.");

  // Use this one: the reply is the answer; the edited one is kept, edits and all.
  const used = acceptProposal(block);
  assert.equal(answerText(used), "A different answer, with 12% this time.");
  assert.equal(used.rerun, undefined);
  assert.deepEqual(used.rerunNotice, { kind: "new", previous: 1 });
  const back = showAnswerVersion(used, 1);
  assert.equal(answerText(back), answerText(edited));
  assert.ok(isAnswerEdited(back));

  // Dismiss: the reply goes, the edited answer stays exactly as it was.
  const dismissed = dismissRerun(block);
  assert.deepEqual(dismissed, edited);
});

test("re-run of an unedited answer shows the reply with a way back", () => {
  const q = question();
  const { block, outcome } = finishRerun(startRerun(q, q.question, "r1"), "r1", fresh(q));
  assert.equal(outcome, "new");
  assert.equal(answerText(block), "A different answer, with 12% this time.");
  assert.deepEqual(block.rerunNotice, { kind: "new", previous: 1 });
  assert.deepEqual(versionInfo(block), { n: 2, total: 2, prev: 1, next: undefined });
  // "Go back" is the earlier answer, untouched, and clears the banner.
  const back = showAnswerVersion(block, 1);
  assert.equal(answerText(back), answerText(q));
  assert.equal(back.rerunNotice, undefined);
});

test("an identical reply adds no version and says so", () => {
  const q = question();
  const { block, outcome } = finishRerun(startRerun(q, q.question, "r1"), "r1", replay(q));
  assert.equal(outcome, "same");
  assert.equal(versionInfo(block).total, 1);
  assert.equal(block.versions, undefined);
  assert.deepEqual(block.rerunNotice, { kind: "same" });
  assert.equal(answerText(block), answerText(q));

  // Same for an edited answer whose original is what came back.
  const edited = editFirstParagraph(q);
  const same = finishRerun(startRerun(edited, q.question, "r2"), "r2", replay(q));
  assert.equal(same.outcome, "same");
  assert.equal(answerText(same.block), answerText(edited));
});

test("a late reply from a superseded or undone re-run does not land", () => {
  const q = question();
  const running = startRerun(q, q.question, "r1");
  assert.equal(finishRerun(running, "other", fresh(q)).outcome, "stale");
  // Undo took the re-run back: the block no longer has it.
  assert.equal(finishRerun(q, "r1", fresh(q)).outcome, "stale");
  assert.equal(failRerun(q, "r1", "boom"), q);
});

test("a failed re-run leaves the answer and can be dismissed", () => {
  const q = question();
  const failed = failRerun(startRerun(q, q.question, "r1"), "r1", "TypeError: network error");
  assert.equal(answerText(failed), answerText(q));
  assert.equal(failed.rerun?.state, "error");
  assert.equal(readableRunError(failed.rerun?.errorMessage), INTERRUPTED_MESSAGE);
  assert.deepEqual(dismissRerun(failed), q);
});

test("undo reverses a re-run and everything it did, in one step", () => {
  const q = editFirstParagraph(question());
  const before = notebook([q], "t0");
  let h: History = EMPTY_HISTORY;
  // Starting the re-run is the step; its result is not.
  h = pushStep(h, before);
  const running = notebook([startRerun(q, q.question, "r1")], "t1");
  const settled = notebook([finishRerun(running.blocks[0] as StoredNotebookBlockQuery, "r1", fresh(q)).block], "t2");
  const used = notebook([acceptProposal(settled.blocks[0] as StoredNotebookBlockQuery)], "t3");
  h = pushStep(h, settled);
  // Undo "use this one", then undo the re-run itself.
  const u1 = undoStep(h, used)!;
  assert.deepEqual(u1.to, settled);
  const u2 = undoStep(u1.history, u1.to)!;
  assert.deepEqual(u2.to, before);
  assert.equal(undoStep(u2.history, u2.to), null);
});

test("a reload mid-run reads as interrupted, never as a network error", () => {
  const q = question();
  const nb = notebook([
    { ...q, state: "running", result: undefined },
    startRerun({ ...q, id: "b2" }, q.question, "r1"),
  ]);
  const settled = settleInterruptedRuns(nb);
  const [first, second] = settled.blocks as StoredNotebookBlockQuery[];
  assert.equal(first.state, "error");
  assert.equal(first.errorMessage, INTERRUPTED_MESSAGE);
  assert.equal(second.state, "done", "the answer that was on screen stays");
  assert.equal(second.rerun?.state, "error");
  assert.equal(readableRunError("TypeError: network error"), INTERRUPTED_MESSAGE);
  assert.equal(readableRunError("chat 400: bad question"), "chat 400: bad question");
});

test("Restore original says how many edits it discards", () => {
  const q = question();
  assert.equal(countAnswerEdits(q), 0);
  const one = editFirstParagraph(q);
  assert.equal(countAnswerEdits(one), 1);
  const md = answerText(one);
  const table = answerChunks(md).find((c) => c.kind === "table");
  assert.ok(table, "fixture has a table");
  let two = withAnswerText(one, replaceChunk(md, table, replaceTableCell(table.source, 1, 1, "$1")));
  const md2 = answerText(two);
  const t2 = answerChunks(md2).find((c) => c.kind === "table")!;
  two = withAnswerText(two, replaceChunk(md2, t2, replaceTableCell(t2.source, 2, 1, "$2")));
  assert.equal(countAnswerEdits(two), 3);
  assert.equal(originalAnswerText(two), originalAnswerText(q));
});

test("a link's open arrow is not part of the edited text", () => {
  const el = (name: string, children: MdNode[] = [], attrs: Record<string, string> = {}): MdNode => ({
    nodeType: 1,
    nodeName: name,
    textContent: children.map((c) => c.textContent ?? "").join(""),
    childNodes: children,
    getAttribute: (k) => attrs[k] ?? null,
  });
  const txt = (s: string): MdNode => ({ nodeType: 3, nodeName: "#text", textContent: s, childNodes: [] });
  const p = el("DIV", [
    el("P", [
      txt("See "),
      el("A", [txt("CPI")], { href: "https://x.ca/t" }),
      el("A", [txt("↗")], { href: "https://x.ca/t", "data-md-skip": "" }),
      txt("."),
    ]),
  ]);
  assert.equal(blockMarkdown(p), "See [CPI](https://x.ca/t).");
});

// ---------------------------------------------------------------------------
// Esc cancels, Enter and leaving save
// ---------------------------------------------------------------------------

test("Esc cancels an in-place edit; Enter and blur save", () => {
  const s = editSession();
  s.begin("<p>Old</p>");
  assert.deepEqual(s.end("<p>New</p>", "Escape"), { save: false, revert: true });
  assert.equal(s.active, false);

  s.begin("<p>Old</p>");
  assert.deepEqual(s.end("<p>Old</p>", "Escape"), { save: false, revert: false }, "nothing to put back");

  s.begin("<p>Old</p>");
  assert.deepEqual(s.end("<p>New</p>", "Enter"), { save: true, revert: false });
  s.begin("<p>Old</p>");
  assert.deepEqual(s.end("<p>New</p>", "blur"), { save: true, revert: false });
  // Visiting without changing saves nothing.
  s.begin("<p>Old</p>");
  assert.deepEqual(s.end("<p>Old</p>", "blur"), { save: false, revert: false });
  // The blur that follows Esc is not a second save.
  s.begin("<p>Old</p>");
  s.end("<p>New</p>", "Escape");
  assert.deepEqual(s.end("<p>New</p>", "blur"), { save: false, revert: false });
});

// ---------------------------------------------------------------------------
// Undo history that survives reloads
// ---------------------------------------------------------------------------

function steps(n: number): { history: History; present: StoredNotebook } {
  const q = question();
  let h: History = EMPTY_HISTORY;
  let cur = notebook([q], "t0");
  for (let i = 1; i <= n; i++) {
    h = pushStep(h, cur);
    cur = notebook([...cur.blocks, { type: "prose", id: `p${i}`, markdown: `Note ${i}` }], `t${i}`);
  }
  return { history: h, present: cur };
}

test("undo history round-trips through storage and survives a reload", () => {
  const { history, present } = steps(5);
  const store = new MemoryStore();
  assert.equal(saveHistory(store, present.id, history, present), 5);
  // A reload: a new page reads it back for the notebook as saved.
  const loaded = loadHistory(store, present.id, present);
  assert.deepEqual(loaded, json(history));
  const u = undoStep(loaded, present)!;
  assert.equal(u.to.blocks.length, present.blocks.length - 1);
  const r = redoStep(u.history, u.to)!;
  assert.deepEqual(r.to, present);
});

test("undo skips a step that would change nothing", () => {
  const q = question();
  const before = notebook([q], "t0");
  // A re-run that came back the same, its note then dismissed: the
  // document is back where it started, but the step was recorded.
  const h = pushStep(pushStep(EMPTY_HISTORY, { ...notebook([q], "t-1"), title: "Older title" }), before);
  const now = notebook([{ ...q }], "t2");
  const u = undoStep(h, now)!;
  assert.equal(u.to.updatedAt, "t-1");
  assert.equal(undoStep(pushStep(EMPTY_HISTORY, before), now), null);
});

test("undo history keeps the newest steps, about fifty", () => {
  const { history } = steps(HISTORY_LIMIT + 10);
  assert.equal(history.past.length, HISTORY_LIMIT);
  assert.equal(history.past[0].updatedAt, "t10");
});

test("shared blocks are stored once, so fifty steps stay small", () => {
  const { history, present } = steps(HISTORY_LIMIT);
  const raw = encodeHistory(history, present);
  const naive = JSON.stringify(history);
  assert.ok(raw.length * 10 < naive.length, `${raw.length} vs ${naive.length}`);
});

test("a history that does not lead to the saved notebook is dropped", () => {
  const { history, present } = steps(3);
  const raw = encodeHistory(history, present);
  // Another tab saved after this history was written.
  assert.deepEqual(decodeHistory(raw, { ...present, updatedAt: "elsewhere" }), EMPTY_HISTORY);
  assert.deepEqual(decodeHistory("not json", present), EMPTY_HISTORY);
  assert.deepEqual(decodeHistory(null, present), EMPTY_HISTORY);
});

test("when storage is full, the oldest steps go first", () => {
  const { history, present } = steps(8);
  const store = new MemoryStore();
  store.limit = encodeHistory({ past: history.past.slice(-4), future: [] }, present).length;
  const kept = saveHistory(store, present.id, history, present);
  assert.equal(kept, 4);
  const loaded = loadHistory(store, present.id, present);
  assert.deepEqual(loaded.past, json(history.past.slice(-4)));
  // With nothing to keep, nothing is stored.
  saveHistory(store, present.id, EMPTY_HISTORY, present);
  assert.equal(store.getItem(historyKey(present.id)), null);
});

// ---------------------------------------------------------------------------
// Two tabs
// ---------------------------------------------------------------------------

test("a tab that loaded an older save may not overwrite a newer one", () => {
  // Tab A and tab B load the same save.
  const saved = { updatedAt: "t1" };
  let baseA: string | null = saved.updatedAt;
  const baseB: string | null = saved.updatedAt;
  // Tab A writes: nothing newer is stored, so it may.
  assert.equal(isStaleWrite(baseA, saved), false);
  const afterA = { updatedAt: "t2" };
  baseA = afterA.updatedAt;
  // Tab B tries to write over A's save: stale.
  assert.equal(isStaleWrite(baseB, afterA), true);
  // Tab A keeps writing over its own save.
  assert.equal(isStaleWrite(baseA, afterA), false);
  // A brand-new notebook another tab saved first is someone else's save.
  assert.equal(isStaleWrite(null, afterA), true);
  assert.equal(isStaleWrite(null, null), false);
});
