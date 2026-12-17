/**
 * "Write freely": one editing model for answers and text blocks,
 * paragraphs split and joined, parts of an answer hidden or deleted,
 * sections, real titles, and the stored notebook's schema version.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { landed } from "./fixtures";
import {
  answerChunks,
  answerTableEdited,
  answerText,
  blockMarkdown,
  exportAnswerText,
  hiddenChunkCount,
  isAnswerEdited,
  isChunkHidden,
  mergeChunkBackward,
  originalTableIndexes,
  remapHidden,
  removeAnswerChunk,
  replaceChunk,
  restoreOriginalAnswer,
  showAnswerVersion,
  beginRerun,
  toggleChunkHidden,
  withAnswerText,
  type MdNode,
} from "../lib/answer-edit";
import { resolveChart } from "../lib/notebook";
import { buildReport, type ReportNode } from "../lib/report";
import { exportNotebookAsMarkdown } from "../components/notebook/export";
import {
  attachChart,
  detachChart,
  duplicateUnit,
  inSection,
  moveUnit,
  moveUnitTo,
  removeUnit,
  snapToBoundary,
  toggleUnitHidden,
  units,
} from "../lib/sections";
import { cleanNotebookTitle, notebookTitleFor, titleFromQuestion, titleRepeatsQuestion } from "../lib/titles";
import { migrateNotebook, NOTEBOOK_SCHEMA_VERSION } from "../lib/notebook-schema";
import {
  commandFor,
  EMPTY_FORMAT,
  FORMAT_COMMANDS,
  inlineShortcut,
  isActive,
  markdownShortcut,
  normalizeLinkUrl,
} from "../lib/rich-text";
import type {
  StoredNotebook,
  StoredNotebookBlock,
  StoredNotebookBlockChart,
  StoredNotebookBlockProse,
  StoredNotebookBlockQuery,
} from "../lib/storage";

const here = path.dirname(fileURLToPath(import.meta.url));

// A tiny DOM stand-in for the serializer: what the browser leaves in an
// editor after each kind of edit.
const el = (name: string, children: MdNode[] = [], attrs: Record<string, string> = {}): MdNode => ({
  nodeType: 1,
  nodeName: name,
  textContent: children.map((c) => c.textContent ?? "").join(""),
  childNodes: children,
  getAttribute: (k) => attrs[k] ?? null,
});
const txt = (s: string): MdNode => ({ nodeType: 3, nodeName: "#text", textContent: s, childNodes: [] });
const root = (...children: MdNode[]) => el("DIV", children);

function nb(blocks: StoredNotebookBlock[], title = "Notebook"): StoredNotebook {
  return { schemaVersion: 2, id: "n", title, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z", blocks };
}

const q = (id: string, extra: Partial<StoredNotebookBlockQuery> = {}): StoredNotebookBlockQuery => ({
  type: "query",
  id,
  question: `Question ${id}`,
  conversationId: `c-${id}`,
  state: "done",
  ...extra,
});
const chart = (id: string, source: string, extra: Partial<StoredNotebookBlockChart> = {}): StoredNotebookBlockChart => ({
  type: "chart",
  id,
  sourceBlockId: source,
  ...extra,
});
const prose = (id: string, markdown = "Text"): StoredNotebookBlockProse => ({ type: "prose", id, markdown });
const ids = (blocks: StoredNotebookBlock[] | null) => (blocks ?? []).map((b) => b.id).join(" ");

// ---------------------------------------------------------------------------
// Paragraph split and merge
// ---------------------------------------------------------------------------

test("Enter in a paragraph: the editor holds two paragraphs, saved as two chunks", () => {
  const md = "First sentence. Second sentence.\n\n| A | B |\n| --- | --- |\n| x | 1 |";
  const chunk = answerChunks(md)[0];
  // What the browser leaves after Enter between the sentences.
  const edited = blockMarkdown(root(el("P", [txt("First sentence.")]), el("P", [txt("Second "), el("STRONG", [txt("sentence")]), txt(".")])));
  assert.equal(edited, "First sentence.\n\nSecond **sentence**.");
  const next = replaceChunk(md, chunk, edited);
  const kinds = answerChunks(next).map((c) => c.kind);
  assert.deepEqual(kinds, ["text", "text", "table"]);
  assert.equal(answerChunks(next)[1].source, "Second **sentence**.");
});

test("Shift+Enter is a line break inside the paragraph", () => {
  assert.equal(blockMarkdown(root(el("P", [txt("Line one"), el("BR"), txt("line two")]))), "Line one  \nline two");
  // A trailing <br> the browser keeps in a paragraph is not a break.
  assert.equal(blockMarkdown(root(el("P", [txt("Alone"), el("BR")]))), "Alone");
});

test("typing straight into an empty editor is one paragraph, not one per element", () => {
  assert.equal(blockMarkdown(root(txt("Rose "), el("B", [txt("12%")]), txt(" in 2024."))), "Rose **12%** in 2024.");
  assert.equal(blockMarkdown(root(el("DIV", [txt("a "), el("I", [txt("b")])]), el("DIV", [txt("c")]))), "a *b*\n\nc");
});

test("Backspace at the start joins a paragraph to the one before", () => {
  const md = "Spending rose.\n\nIt fell later.\n\n| A |\n| --- |\n| 1 |\n\nAfter the table.";
  const r = mergeChunkBackward(md, 1, "It fell later.");
  assert.ok(r);
  assert.equal(r.text, "Spending rose. It fell later.\n\n| A |\n| --- |\n| 1 |\n\nAfter the table.");
  assert.equal(r.merged, "Spending rose. It fell later.");
  assert.equal(r.space, true);
  // Into a list: the text joins the last item.
  const list = mergeChunkBackward("- a\n- b\n\nmore", 1, "more");
  assert.equal(list?.text, "- a\n- b more");
  // A heading's marker goes when it joins a paragraph.
  assert.equal(mergeChunkBackward("Intro\n\n## Notes", 1, "## Notes")?.text, "Intro Notes");
  // Exactly one space at the join, whatever whitespace either side had.
  const padded = mergeChunkBackward("Ends with a space.  \n\nNext", 1, "   Next");
  assert.equal(padded?.merged, "Ends with a space. Next");
  // Joining an empty paragraph adds nothing.
  const empty = mergeChunkBackward("Kept.\n\nx", 1, "");
  assert.equal(empty?.merged, "Kept.");
  assert.equal(empty?.space, false);
  // Nothing to join after a table, or at the start of the answer.
  assert.equal(mergeChunkBackward(md, 3, "After the table."), null);
  assert.equal(mergeChunkBackward(md, 0, "Spending rose."), null);
});

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

test("Enter in a list adds an item; Enter on an empty item ends the list", () => {
  // The browser's list after Enter, typing, Enter, Enter (out of the list).
  const after = root(
    el("UL", [el("LI", [txt("first")]), el("LI", [txt("second")])]),
    el("P", [txt("Back to text.")]),
  );
  assert.equal(blockMarkdown(after), "- first\n- second\n\nBack to text.");
  // An empty item left behind is dropped.
  assert.equal(blockMarkdown(root(el("UL", [el("LI", [txt("one")]), el("LI", [el("BR")])]))), "- one");
  // Numbered lists number themselves, from their start.
  assert.equal(blockMarkdown(root(el("OL", [el("LI", [txt("a")]), el("LI", [txt("b")]), el("LI", [txt("c")])], { start: "3" }))), "3. a\n4. b\n5. c");
  // And an answer chunk built from them splits where the list ends.
  assert.deepEqual(answerChunks("- first\n- second\n\nBack to text.").map((c) => c.source), ["- first\n- second", "Back to text."]);
});

// ---------------------------------------------------------------------------
// Format bar
// ---------------------------------------------------------------------------

test("format bar commands: the browser command each button runs, and toggling off", () => {
  assert.deepEqual(FORMAT_COMMANDS.map((c) => c.id), ["bold", "italic", "link", "bulleted", "numbered", "heading"]);
  const s = EMPTY_FORMAT;
  assert.deepEqual(commandFor("bold", s, { headingLevel: 3 }), { command: "bold" });
  assert.deepEqual(commandFor("italic", s, { headingLevel: 3 }), { command: "italic" });
  assert.deepEqual(commandFor("bulleted", s, { headingLevel: 3 }), { command: "insertUnorderedList" });
  assert.deepEqual(commandFor("numbered", s, { headingLevel: 3 }), { command: "insertOrderedList" });
  // Heading: the editor's level (3 in answers, 2 in text blocks), and back to a paragraph.
  assert.deepEqual(commandFor("heading", s, { headingLevel: 3 }), { command: "formatBlock", value: "<h3>" });
  assert.deepEqual(commandFor("heading", s, { headingLevel: 2 }), { command: "formatBlock", value: "<h2>" });
  assert.deepEqual(commandFor("heading", { ...s, heading: 2 }, { headingLevel: 2 }), { command: "formatBlock", value: "<p>" });
  // Link: needs an address; in a link, removes it.
  assert.equal(commandFor("link", s, { headingLevel: 3 }), null);
  assert.deepEqual(commandFor("link", s, { headingLevel: 3, url: "statcan.gc.ca/t1" }), { command: "createLink", value: "https://statcan.gc.ca/t1" });
  assert.equal(commandFor("link", s, { headingLevel: 3, url: "javascript:alert(1)" }), null);
  assert.deepEqual(commandFor("link", { ...s, link: "https://x.ca" }, { headingLevel: 3 }), { command: "unlink" });
  // Pressed state.
  assert.equal(isActive("numbered", { ...s, list: "ol" }), true);
  assert.equal(isActive("bulleted", { ...s, list: "ol" }), false);
  assert.equal(isActive("link", { ...s, link: "" }), true);
});

test("link addresses: web and mail only", () => {
  assert.equal(normalizeLinkUrl("https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000401"), "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000401");
  assert.equal(normalizeLinkUrl("open.canada.ca"), "https://open.canada.ca");
  assert.equal(normalizeLinkUrl("mailto:someone@example.ca"), "mailto:someone@example.ca");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "two words", "", "https://", "localhost"]) assert.equal(normalizeLinkUrl(bad), null, bad);
});

test("what each command leaves in the editor saves as the same Markdown", () => {
  // Bold, italic, link (Chrome writes <b>, <i>, <a href>).
  assert.equal(
    blockMarkdown(root(el("P", [el("B", [txt("Up")]), txt(" "), el("I", [txt("sharply")]), txt(", per "), el("A", [txt("StatCan")], { href: "https://statcan.gc.ca" })]))),
    "**Up** *sharply*, per [StatCan](https://statcan.gc.ca)",
  );
  // Heading and lists.
  assert.equal(blockMarkdown(root(el("H3", [txt("Notes")]), el("UL", [el("LI", [txt("a")])]), el("OL", [el("LI", [txt("b")])]))), "### Notes\n\n- a\n\n1. b");
  // A span the browser styles while joining lines is unwrapped; the
  // prose vocabulary's colour and size survive, in its own spelling.
  assert.equal(blockMarkdown(root(el("P", [el("SPAN", [txt("plain")], { style: "font-size: 24px; color: rgb(27, 26, 23);" })]))), "plain");
  assert.equal(
    blockMarkdown(root(el("P", [el("SPAN", [txt("navy")], { style: "color: rgb(0, 58, 108);", "data-prose-style": "color:#003A6C" })]))),
    '<span style="color:#003A6C">navy</span>',
  );
  // A table typed into a text block survives.
  assert.equal(
    blockMarkdown(root(el("TABLE", [el("THEAD", [el("TR", [el("TH", [txt("A")]), el("TH", [txt("B")])])]), el("TBODY", [el("TR", [el("TD", [txt("x|y")]), el("TD", [txt("1")])])])]))),
    "| A | B |\n| --- | --- |\n| x\\|y | 1 |",
  );
});

test("Markdown shortcuts as you type", () => {
  assert.deepEqual(markdownShortcut("#"), { command: "formatBlock", value: "<h1>" });
  assert.deepEqual(markdownShortcut("###"), { command: "formatBlock", value: "<h3>" });
  assert.deepEqual(markdownShortcut("-"), { command: "insertUnorderedList" });
  assert.deepEqual(markdownShortcut("*"), { command: "insertUnorderedList" });
  assert.deepEqual(markdownShortcut("1."), { command: "insertOrderedList" });
  assert.equal(markdownShortcut("####"), null);
  assert.equal(markdownShortcut("Total -"), null);
  assert.deepEqual(inlineShortcut("Spending **rose**"), { start: 9, inner: "rose", command: "bold" });
  assert.deepEqual(inlineShortcut("very *much*"), { start: 5, inner: "much", command: "italic" });
  assert.equal(inlineShortcut("2 * 3 = 6 *"), null);
  assert.equal(inlineShortcut("**"), null);
  // And typed Markdown left as text still saves as formatting.
  assert.equal(blockMarkdown(root(el("P", [txt("**bold** and - not a list")]))), "**bold** and - not a list");
});

// ---------------------------------------------------------------------------
// Parts of an answer: hidden from export, deleted
// ---------------------------------------------------------------------------

function spending() {
  const { blocks } = landed("spending");
  return { blocks, q: blocks[0] as StoredNotebookBlockQuery };
}

test("a part kept out of the export: not an edit, dimmed, and left out of PDF, Word and Markdown", () => {
  const { blocks, q } = spending();
  const table = answerChunks(answerText(q)).find((c) => c.kind === "table")!;
  const hidden = toggleChunkHidden(q, table.source);
  assert.equal(isAnswerEdited(hidden), false);
  assert.equal(isChunkHidden(hidden, table.source), true);
  assert.equal(hiddenChunkCount(hidden), 1);
  assert.ok(!exportAnswerText(hidden).includes(table.source));
  assert.ok(answerText(hidden).includes(table.source), "still on screen");
  const doc = nb([hidden, ...blocks.slice(1)]);
  const report = buildReport(doc);
  const tables = report.nodes.filter((n): n is Extract<ReportNode, { kind: "table" }> => n.kind === "table");
  const firstHeader = table.source.split("\n")[0];
  assert.ok(!tables.some((t) => firstHeader.includes(t.columns[0]) && t.columns.every((c) => firstHeader.includes(c))), "table not in the PDF/Word model");
  assert.ok(!exportNotebookAsMarkdown(doc).includes(firstHeader), "table not in the Markdown");
  // Its chart still exports.
  assert.ok(report.nodes.some((n) => n.kind === "chart" || (n.kind === "heading" && n.level === 3)));
  // Toggled back, it exports again.
  assert.ok(exportAnswerText(toggleChunkHidden(hidden, table.source)).includes(table.source));
});

test("an edit to a hidden part carries the mark; Enter splitting it hides both halves", () => {
  const b = toggleChunkHidden(q("x", { result: { assistantText: "Keep.\n\nDrop this.", sql: "", rows: [], packageIds: [] } }), "Drop this.");
  const split = remapHidden(withAnswerText(b, "Keep.\n\nDrop\n\nthis."), "Drop this.", ["Drop", "this."]);
  assert.deepEqual(split.hiddenChunks, ["Drop", "this."]);
  assert.equal(exportAnswerText(split), "Keep.");
});

test("deleting the answer's 35-row table keeps its chart, without an 'edited' note", () => {
  const { blocks, q } = spending();
  const text = answerText(q);
  const i = answerChunks(text).findIndex((c) => c.kind === "table");
  const src = answerChunks(text)[i].source;
  const cut = removeAnswerChunk(q, i, src);
  assert.ok(isAnswerEdited(cut));
  assert.ok(!answerText(cut).includes(src));
  assert.ok(!/\n{3,}/.test(answerText(cut)), "no hole left behind");
  assert.equal(answerTableEdited(cut, 0), false);
  const after = [cut, ...blocks.slice(1)];
  const charts = after.filter((b): b is StoredNotebookBlockChart => b.type === "chart");
  assert.ok(charts.length > 0);
  for (const c of charts) {
    const r = resolveChart(c, after);
    assert.ok(r, "chart still draws");
    assert.ok(!r.notes.some((n) => /edited by hand/.test(n)));
  }
  // Restore original brings the table back.
  assert.ok(answerText(restoreOriginalAnswer(cut)).includes(src));
  // A stale index still finds the chunk by its text.
  assert.ok(!answerText(removeAnswerChunk(q, 0, src)).includes(src));
});

test("Chart this table follows the table, not its position, once one is deleted", () => {
  const original = "Intro\n\n| A | B |\n| --- | --- |\n| x | 1 |\n\n| C | D |\n| --- | --- |\n| y | 2 |";
  const shown = "Intro\n\n| C | D |\n| --- | --- |\n| y | 2 |";
  assert.deepEqual(originalTableIndexes(shown, original), [1]);
  assert.deepEqual(originalTableIndexes(original, original), [0, 1]);
});

test("hidden parts travel with answer versions and go with a re-run", () => {
  const b = toggleChunkHidden(q("x", { result: { assistantText: "A.\n\nB.", sql: "", rows: [], packageIds: [] } }), "B.");
  const running = beginRerun(b, "Question x");
  assert.equal(running.hiddenChunks, undefined);
  const back = showAnswerVersion({ ...running, state: "done", result: { assistantText: "New.", sql: "", rows: [], packageIds: [] } }, 1);
  assert.deepEqual(back.hiddenChunks, ["B."]);
});

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

test("a question and the charts after it are one unit; other blocks stand alone", () => {
  const blocks = [prose("t"), q("a"), chart("a1", "a"), chart("a2", "a"), q("b"), chart("b1", "b", { detached: true }), chart("x", "a")];
  assert.deepEqual(
    units(blocks).map((u) => [u.start, u.end]),
    [[0, 1], [1, 4], [4, 5], [5, 6], [6, 7]],
  );
  assert.equal(inSection(blocks, 2), true);
  assert.equal(inSection(blocks, 1), false);
  assert.equal(inSection(blocks, 5), false);
});

test("moving a section moves its charts; Alt+↑/↓ steps over whole sections", () => {
  const blocks = [prose("t"), q("a"), chart("a1", "a"), q("b"), chart("b1", "b"), chart("b2", "b"), prose("end")];
  assert.equal(ids(moveUnit(blocks, 1, -1)), "a a1 t b b1 b2 end");
  assert.equal(ids(moveUnit(blocks, 3, -1)), "t b b1 b2 a a1 end");
  // Moving from one of its charts moves the section.
  assert.equal(ids(moveUnit(blocks, 5, 1)), "t a a1 end b b1 b2");
  assert.equal(moveUnit(blocks, 0, -1), null);
  // Dropped by drag: never between a question and its chart.
  assert.equal(snapToBoundary(blocks, 2), 1);
  assert.equal(snapToBoundary(blocks, 5), 6);
  assert.equal(ids(moveUnitTo(blocks, 0, 5)), "a a1 b b1 b2 t end");
  assert.equal(ids(moveUnitTo(blocks, 3, 0)), "b b1 b2 t a a1 end");
});

test("duplicate, hide and delete a section as one; a chart on its own", () => {
  const blocks = [q("a", { result: { assistantText: "x", sql: "", rows: [], packageIds: [] } }), chart("a1", "a"), chart("a2", "a"), prose("t")];
  let n = 0;
  const dup = duplicateUnit(blocks, 0, () => `new${++n}`)!;
  assert.equal(ids(dup.blocks), "a a1 a2 new1 new3 new4 t");
  assert.equal(dup.firstId, "new1");
  // The copied charts draw from the copied question.
  assert.deepEqual(dup.blocks.slice(4, 6).map((b) => (b as StoredNotebookBlockChart).sourceBlockId), ["new1", "new1"]);
  assert.deepEqual(units(dup.blocks).map((u) => u.end - u.start), [3, 3, 1]);
  // A chart duplicates alone, and stays in the section.
  assert.equal(ids(duplicateUnit(blocks, 1, () => "c")!.blocks), "a a1 c a2 t");

  const hidden = toggleUnitHidden(blocks, 0)!;
  assert.deepEqual(hidden.map((b) => !!b.hidden), [true, true, true, false]);
  assert.deepEqual(toggleUnitHidden(blocks, 2)!.map((b) => !!b.hidden), [false, false, true, false]);

  const gone = removeUnit(blocks, 0)!;
  assert.equal(ids(gone.blocks), "t");
  assert.equal(gone.removed.length, 3);
  assert.equal(ids(removeUnit(blocks, 1)!.blocks), "a a2 t");
});

test("Detach from question: the chart moves on its own; Attach puts it back", () => {
  const blocks = [q("a"), chart("a1", "a"), chart("a2", "a"), prose("t")];
  const off = detachChart(blocks, "a1")!;
  // Placed after the section, so a2 stays in it.
  assert.equal(ids(off), "a a2 a1 t");
  assert.equal((off[2] as StoredNotebookBlockChart).detached, true);
  assert.deepEqual(units(off).map((u) => u.end - u.start), [2, 1, 1]);
  assert.equal(ids(moveUnit(off, 2, -1)), "a1 a a2 t");
  assert.equal(detachChart(off, "a1"), null);
  const back = attachChart(moveUnit(off, 2, 1)!, "a1")!;
  assert.equal(ids(back), "a a2 a1 t");
  assert.equal((back[2] as StoredNotebookBlockChart).detached, undefined);
  assert.deepEqual(units(back).map((u) => u.end - u.start), [3, 1]);
});

// ---------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------

test("a title from a question: a short headline, by rule, never '…'", () => {
  const cases: [string, string][] = [
    ["Which federal departments spent the most on travel in 2024-25?", "Federal department travel spending, 2024–25"],
    ["What was the CPI inflation rate in Canada in 2024?", "CPI inflation rate in Canada, 2024"],
    ["How much did Doug Ford's office spend on travel?", "Doug Ford's office spending on travel"],
    ["How has food inflation changed since 2015?", "Change in food inflation since 2015"],
    ["What is the population of Nunavut?", "Population of Nunavut"],
    ["Who are the top recipients of federal contracts in 2023?", "Top recipients of federal contracts, 2023"],
    ["How many federal employees are there in Quebec?", "Number of federal employees in Quebec"],
    ["Show me federal grants to Ontario universities since 2020", "Federal grants to Ontario universities since 2020"],
    ["What travel and hospitality expenses has Ontario Premier Doug Ford's office disclosed for 2025?", "Travel and hospitality expenses disclosed by Ontario Premier Doug Ford's office, 2025"],
  ];
  for (const [question, title] of cases) assert.equal(titleFromQuestion(question), title, question);
  const long = titleFromQuestion(
    "What's the year-over-year change in CPI for food in Canada for each month of 2025 compared with the same month a year earlier, by province and territory?",
  );
  assert.ok(long.length <= 90 && !/…/.test(long) && !/\?$/.test(long), long);
});

test("a stored title cut with '…' is cleaned; a title someone wrote is kept", () => {
  const qs = ["Which federal departments spent the most on travel in 2024-25?"];
  assert.equal(cleanNotebookTitle("Which federal departments spent the most on travel in…", qs), "Federal department travel spending, 2024–25");
  assert.equal(cleanNotebookTitle("Something else…", qs), "Something else");
  assert.equal(cleanNotebookTitle("My travel piece", qs), "My travel piece");
  assert.equal(notebookTitleFor("Which federal departments spent the most on travel…", qs), "Federal department travel spending, 2024–25");
  // A title that is the first question word for word was the app's, not
  // the author's: it becomes the headline.
  const contracts = "Which federal departments spent the most on professional services contracts in 2023-24? Top 10.";
  const renamed = cleanNotebookTitle(contracts, [contracts]);
  assert.equal(renamed, "Federal department spending on professional services contracts, 2023–24");
  assert.equal(titleRepeatsQuestion(renamed, contracts), false);
  // Anything short of an exact copy is kept: it may be the author's.
  assert.equal(cleanNotebookTitle("Which federal departments spent the most on travel?", qs), "Which federal departments spent the most on travel?");
  assert.equal(cleanNotebookTitle(qs[0], ["Another question first?", qs[0]]), qs[0]);
  assert.equal(notebookTitleFor(undefined, qs), "Federal department travel spending, 2024–25");
  assert.equal(notebookTitleFor("Travel, for the deputy", qs), "Travel, for the deputy");
});

test("the question under a title that says the same is its subtitle, in every export", () => {
  assert.equal(titleRepeatsQuestion("What is the population of Nunavut?", "What is the population of Nunavut?"), true);
  assert.equal(titleRepeatsQuestion("What is the population of Nun…", "What is the population of Nunavut?"), true);
  assert.equal(titleRepeatsQuestion("Population of Nunavut", "What is the population of Nunavut?"), false);
  const { blocks, q: block } = spending();
  const doc = nb(blocks, block.question);
  const report = buildReport(doc);
  assert.ok(!report.nodes.some((n) => n.kind === "heading" && n.runs.map((r) => r.text).join("") === block.question));
  const sub = report.nodes.find((n) => n.kind === "paragraph" && n.runs.map((r) => r.text).join("") === block.question);
  assert.ok(sub && sub.kind === "paragraph" && sub.runs.every((r) => r.italic));
  const md = exportNotebookAsMarkdown(doc);
  assert.ok(md.includes(`_${block.question}_`) && !md.includes(`### ${block.question}`));
  // With a different title, it stays a heading.
  assert.ok(buildReport(nb(blocks, "Contracts")).nodes.some((n) => n.kind === "heading" && n.runs.map((r) => r.text).join("") === block.question));
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(here, "fixtures", name), "utf8"));
}

test("a version-1 notebook (today's stored shape) migrates to version 2", () => {
  const raw = fixture("notebook-v1.json") as StoredNotebook;
  assert.equal(raw.schemaVersion, undefined);
  const r = migrateNotebook(raw);
  assert.equal(r.from, 1);
  assert.equal(r.changed, true);
  const m = r.notebook;
  assert.equal(m.schemaVersion, NOTEBOOK_SCHEMA_VERSION);
  // The cut title is a headline now.
  assert.ok(!/…/.test(m.title));
  assert.equal(m.title, "Travel and hospitality expenses disclosed by Ontario Premier Doug Ford's office, 2025");
  // The inline chart became a block after its question, with a stable id.
  const i = m.blocks.findIndex((b) => b.id === "q-cpi");
  assert.equal((m.blocks[i] as StoredNotebookBlockQuery).chart, undefined);
  assert.deepEqual(m.blocks[i + 1], { type: "chart", id: "q-cpi-chart", sourceBlockId: "q-cpi", overrides: { type: "line" } });
  // Everything else is as stored: answers, prose (styled spans and all), the source link.
  assert.deepEqual(m.blocks[0], raw.blocks[0]);
  assert.deepEqual(m.blocks[2], raw.blocks[2]);
  assert.deepEqual(m.source, raw.source);
  assert.equal(m.updatedAt, raw.updatedAt);
  // Still plain JSON, as the jsonb column will hold it.
  assert.deepEqual(JSON.parse(JSON.stringify(m)), m);
  // The migrated notebook exports.
  assert.ok(buildReport(m).nodes.length > 0);
});

test("migration is idempotent, keeps newer documents, and survives damaged ones", () => {
  const once = migrateNotebook(fixture("notebook-v1.json")).notebook;
  const twice = migrateNotebook(JSON.parse(JSON.stringify(once)));
  assert.equal(twice.changed, false);
  assert.deepEqual(twice.notebook, once);
  // A document from a newer build is not rewritten down.
  const future = { ...once, schemaVersion: 99, title: "Kept…", extra: { x: 1 } };
  const f = migrateNotebook(future);
  assert.equal(f.changed, false);
  assert.equal(f.notebook.title, "Kept…");
  assert.equal(f.notebook.schemaVersion, 99);
  // Damaged: no blocks, junk entries, no title.
  const d = migrateNotebook({ id: "x", blocks: [null, 3, { type: "prose", id: "p", markdown: "ok" }] });
  assert.equal(d.notebook.blocks.length, 1);
  assert.equal(d.notebook.title, "Untitled notebook");
  assert.equal(migrateNotebook(null).notebook.blocks.length, 0);
});

test("a v1 notebook titled with its first question gets a headline; a v2 one is left alone", () => {
  const block = fixture("block-ford-travel.json") as StoredNotebookBlockQuery;
  const v1 = { id: "n", title: block.question, createdAt: "", updatedAt: "", blocks: [block] };
  const m = migrateNotebook(v1).notebook;
  assert.notEqual(m.title, block.question);
  assert.equal(m.title, titleFromQuestion(block.question));
  // In a v2 document the title is the author's, even if it is the question.
  const v2 = migrateNotebook({ ...v1, schemaVersion: 2 });
  assert.equal(v2.changed, false);
  assert.equal(v2.notebook.title, block.question);
});

test("a single-question fixture (Ford travel block) migrates without losing a field", () => {
  const block = fixture("block-ford-travel.json") as StoredNotebookBlockQuery;
  const raw = { id: "n", title: `${block.question.slice(0, 59)}…`, createdAt: "", updatedAt: "", blocks: [block] };
  const m = migrateNotebook(raw).notebook;
  assert.deepEqual(m.blocks, [block]);
  assert.ok(!m.title.endsWith("…"));
  assert.equal(titleRepeatsQuestion(m.title, block.question), false);
});
