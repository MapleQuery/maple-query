import { test } from "node:test";
import assert from "node:assert/strict";
import { landed } from "./fixtures";
import {
  answerChunks,
  answerText,
  beginRerun,
  blockMarkdown,
  CHART_FROM_ORIGINAL_NOTE,
  EDITED_NOTE,
  inlineMarkdown,
  isAnswerEdited,
  originalAnswerText,
  parseTableChunk,
  replaceChunk,
  replaceTableCell,
  restoreOriginalAnswer,
  showAnswerVersion,
  versionInfo,
  withAnswerText,
  type MdNode,
} from "../lib/answer-edit";
import { citedSources } from "../lib/turn-to-block";
import { answerDatasets, resolveChart } from "../lib/notebook";
import { buildReport } from "../lib/report";
import { exportNotebookAsMarkdown } from "../components/notebook/export";
import {
  notebooks,
  type StoredNotebook,
  type StoredNotebookBlock,
  type StoredNotebookBlockChart,
  type StoredNotebookBlockQuery,
} from "../lib/storage";

const FIXTURES = ["politician", "provincial-web", "provincial", "spending", "statcan", "travel-ckan", "travel-facts"];

function question(name: string): { blocks: StoredNotebookBlock[]; q: StoredNotebookBlockQuery } {
  const { blocks } = landed(name);
  return { blocks, q: blocks[0] as StoredNotebookBlockQuery };
}

function notebook(blocks: StoredNotebookBlock[]): StoredNotebook {
  return {
    id: "00000000-0000-4000-8000-0000000000ed",
    title: "Edited notebook",
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    blocks,
  };
}

function withFakeStorage<T>(run: () => T): T {
  const store = new Map<string, string>();
  const g = globalThis as { window?: unknown };
  const had = "window" in g;
  const prev = g.window;
  g.window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
    },
  };
  try {
    return run();
  } finally {
    if (had) g.window = prev;
    else delete g.window;
  }
}

/** The first table chunk of an answer, edited at body row 1, column 2. */
function editFirstCell(q: StoredNotebookBlockQuery, value: string): StoredNotebookBlockQuery {
  const text = answerText(q);
  const chunk = answerChunks(text).find((c) => c.kind === "table");
  assert.ok(chunk, "fixture answer has a table");
  return withAnswerText(q, replaceChunk(text, chunk, replaceTableCell(chunk.source, 1, 1, value)));
}

// A tiny DOM stand-in for the serializer.
const el = (name: string, children: MdNode[] = [], attrs: Record<string, string> = {}): MdNode => ({
  nodeType: 1,
  nodeName: name,
  textContent: children.map((c) => c.textContent ?? "").join(""),
  childNodes: children,
  getAttribute: (k) => attrs[k] ?? null,
});
const txt = (s: string): MdNode => ({ nodeType: 3, nodeName: "#text", textContent: s, childNodes: [] });

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

test("every fixture answer splits into chunks that cover it exactly", () => {
  for (const name of FIXTURES) {
    const text = originalAnswerText(question(name).q);
    const chunks = answerChunks(text);
    assert.ok(chunks.length > 0, name);
    for (const c of chunks) {
      assert.equal(text.slice(c.start, c.end), c.source, name);
      // Writing back what is there changes nothing.
      assert.equal(replaceChunk(text, c, c.source), text, name);
    }
    // Only whitespace lies between chunks.
    let rest = text;
    for (const c of [...chunks].reverse()) rest = rest.slice(0, c.start) + rest.slice(c.end);
    assert.equal(rest.trim(), "", name);
  }
});

test("a table right after a paragraph is its own chunk", () => {
  const md = "Intro line.\n| A | B |\n| --- | ---: |\n| x | 1 |\n\nAfter.";
  const chunks = answerChunks(md);
  assert.deepEqual(
    chunks.map((c) => c.kind),
    ["text", "table", "text"],
  );
  const t = parseTableChunk(chunks[1].source);
  assert.deepEqual(t.header, ["A", "B"]);
  assert.deepEqual(t.rows, [["x", "1"]]);
  assert.equal(t.align[1], "right");
});

test("a cell edit rewrites one line and escapes pipes", () => {
  const src = "| Dept | Spend |\n| --- | --- |\n| RCMP | $1M |\n| CBSA | $2M |";
  const next = replaceTableCell(src, 2, 1, "$9M | est.");
  const lines = next.split("\n");
  assert.equal(lines[3], "| CBSA | $9M \\| est. |");
  assert.equal(lines.slice(0, 3).join("\n"), src.split("\n").slice(0, 3).join("\n"));
  assert.deepEqual(parseTableChunk(next).rows[1], ["CBSA", "$9M \\| est."]);
});

test("an edited paragraph, list and cell serialize back to Markdown", () => {
  const p = el("DIV", [
    el("P", [txt("Spending rose "), el("STRONG", [txt("12% ")]), txt("per "), el("A", [txt("StatCan")], { href: "https://x.ca/t" }), txt(".")]),
    txt("\n"),
    el("UL", [txt("\n"), el("LI", [txt("one")]), txt("\n"), el("LI", [el("EM", [txt("two")])])]),
    el("H3", [txt("Notes")]),
  ]);
  assert.equal(blockMarkdown(p), "Spending rose **12%** per [StatCan](https://x.ca/t).\n\n- one\n- *two*\n\n### Notes");
  assert.equal(inlineMarkdown(el("TD", [el("STRONG", [txt("$703M")])])), "**$703M**");
  // A citation in the house style survives a round trip.
  assert.equal(inlineMarkdown(el("P", [txt("["), el("A", [txt("PM")], { href: "https://pm.gc.ca" }), txt("]")])), "[[PM](https://pm.gc.ca)]");
});

// ---------------------------------------------------------------------------
// Edit persistence
// ---------------------------------------------------------------------------

test("an answer edit persists across save and reload, and keeps the original", () => {
  const { blocks, q } = question("travel-ckan");
  const original = originalAnswerText(q);
  const text = answerText(q);
  const first = answerChunks(text).find((c) => c.kind === "text")!;
  const editedQ = editFirstCell(withAnswerText(q, replaceChunk(text, first, "A sentence I rewrote.")), "$1 (edited)");
  assert.ok(isAnswerEdited(editedQ));
  assert.equal(originalAnswerText(editedQ), original, "the returned answer is untouched");

  const nb = notebook([editedQ, ...blocks.slice(1)]);
  const loaded = withFakeStorage(() => {
    notebooks.save(nb);
    return notebooks.load(nb.id);
  });
  const lq = loaded?.blocks[0] as StoredNotebookBlockQuery;
  assert.ok(isAnswerEdited(lq));
  assert.ok(answerText(lq).startsWith("A sentence I rewrote."));
  assert.match(answerText(lq), /\$1 \(edited\)/);
  assert.equal(originalAnswerText(lq), original);
});

test("editing back to the original clears the mark; restore is one step", () => {
  const { q } = question("spending");
  const e = editFirstCell(q, "999");
  assert.ok(isAnswerEdited(e));
  assert.equal(isAnswerEdited(withAnswerText(e, originalAnswerText(e))), false);
  assert.equal(withAnswerText(e, originalAnswerText(e)).editedText, undefined);
  const restored = restoreOriginalAnswer(e);
  assert.equal(answerText(restored), originalAnswerText(q));
  assert.equal(isAnswerEdited(restored), false);
});

test("provenance: sources come from the answer as returned, not the edit", () => {
  const { q } = question("travel-ckan");
  const before = citedSources(originalAnswerText(q), q.result?.sources ?? []);
  // An edit that deletes every link.
  const stripped = withAnswerText(q, answerText(q).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
  assert.ok(isAnswerEdited(stripped));
  assert.deepEqual(citedSources(originalAnswerText(stripped), stripped.result?.sources ?? []), before);
});

test("an edited answer table does not feed charts; the chart says so", () => {
  const { blocks, q } = question("travel-ckan");
  const sets = answerDatasets(q);
  assert.ok(sets.length > 0, "fixture answer has a chartable table");
  const e = editFirstCell(q, "1");
  // Charts read the answer as returned.
  assert.deepEqual(answerDatasets(e).map((d) => d.rows), sets.map((d) => d.rows));
  const chart: StoredNotebookBlockChart = { type: "chart", id: "c-answer", sourceBlockId: q.id, datasetId: sets[0].id };
  const plain = resolveChart(chart, [q, chart, ...blocks.slice(1)]);
  const after = resolveChart(chart, [e, chart, ...blocks.slice(1)]);
  assert.ok(plain && after);
  assert.equal(plain.notes.includes(CHART_FROM_ORIGINAL_NOTE), false);
  assert.ok(after.notes.includes(CHART_FROM_ORIGINAL_NOTE));
  assert.deepEqual(after.model.series.map((s) => s.values), plain.model.series.map((s) => s.values));
});

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

test("every export shows the edit and says it was edited", () => {
  const { blocks, q } = question("travel-ckan");
  const text = answerText(q);
  const first = answerChunks(text).find((c) => c.kind === "text")!;
  const e = withAnswerText(q, replaceChunk(text, first, "My own opening sentence."));
  const nb = notebook([e, ...blocks.slice(1)]);

  const md = exportNotebookAsMarkdown(nb);
  assert.match(md, /My own opening sentence\./);
  assert.ok(md.includes(EDITED_NOTE), "Markdown carries the edited note");

  // PDF and Word are both written from this model.
  const report = buildReport(nb);
  const words = JSON.stringify(report.nodes);
  assert.match(words, /My own opening sentence\./);
  assert.ok(report.nodes.some((n) => n.kind === "note" && n.text === EDITED_NOTE), "report carries the edited note");

  // An unedited notebook says nothing of the sort.
  const clean = notebook(blocks);
  assert.equal(exportNotebookAsMarkdown(clean).includes(EDITED_NOTE), false);
  assert.equal(JSON.stringify(buildReport(clean).nodes).includes(EDITED_NOTE), false);
});

// ---------------------------------------------------------------------------
// Re-running is never destructive
// ---------------------------------------------------------------------------

test("re-running keeps the edited answer as a version, recoverable in one step", () => {
  const { q } = question("statcan");
  const e = editFirstCell(withAnswerText(q, answerText(q)), "42") as StoredNotebookBlockQuery;
  const mine = answerText(e);
  assert.ok(isAnswerEdited(e) || mine === originalAnswerText(q));

  const running = beginRerun(e, e.question);
  assert.equal(running.state, "running");
  assert.equal(running.result, undefined);
  assert.equal(running.editedText, undefined);
  assert.equal(running.answerNo, 2);
  assert.equal(running.versions?.length, 1);
  assert.equal(running.versions?.[0].editedText, e.editedText);

  // The new run lands.
  const done: StoredNotebookBlockQuery = {
    ...running,
    state: "done",
    result: { ...q.result!, assistantText: "A different answer." },
  };
  assert.deepEqual(versionInfo(done), { n: 2, total: 2, prev: 1, next: undefined });

  // One click back: the old answer, with the edits, exactly.
  const back = showAnswerVersion(done, 1);
  assert.equal(answerText(back), mine);
  assert.equal(back.result, q.result);
  assert.equal(back.answerNo, 1);
  assert.deepEqual(versionInfo(back), { n: 1, total: 2, prev: undefined, next: 2 });
  // And forward again: nothing was lost either way.
  const fwd = showAnswerVersion(back, 2);
  assert.equal(answerText(fwd), "A different answer.");
  assert.equal(fwd.versions?.length, 1);

  // A third run numbers after the highest, wherever the reader is.
  assert.equal(beginRerun(back, back.question).answerNo, 3);
});

test("a re-run with a new question keeps the old question with its answer", () => {
  const { q } = question("politician");
  const r = beginRerun(q, "A reworded question?");
  assert.equal(r.question, "A reworded question?");
  assert.equal(r.versions?.[0].question, q.question);
  const done = { ...r, state: "done" as const, result: { ...q.result!, assistantText: "New." } };
  assert.equal(showAnswerVersion(done, 1).question, q.question);
});

test("a first run or a retry after an error keeps no empty version", () => {
  const blank: StoredNotebookBlockQuery = { type: "query", id: "x", question: "Q?", conversationId: "c", state: "idle" };
  const r = beginRerun(blank, "Q?");
  assert.equal(r.versions, undefined);
  assert.equal(r.answerNo, 1);
  const failed = { ...beginRerun(question("spending").q, "Q"), state: "error" as const };
  const retry = beginRerun(failed, "Q");
  assert.equal(retry.versions?.length, 1);
  assert.equal(retry.answerNo, 2);
});

test("versions survive save and reload", () => {
  const { q } = question("spending");
  const e = editFirstCell(q, "7");
  const r = { ...beginRerun(e, e.question), state: "done" as const, result: { ...q.result!, assistantText: "Second." } };
  const loaded = withFakeStorage(() => {
    notebooks.save(notebook([r]));
    return notebooks.load(notebook([r]).id);
  });
  const lq = loaded?.blocks[0] as StoredNotebookBlockQuery;
  assert.equal(versionInfo(lq).total, 2);
  assert.equal(answerText(showAnswerVersion(lq, 1)), answerText(e));
});
