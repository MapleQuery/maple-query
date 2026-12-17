/**
 * The PDF, Word and Markdown exports, read the way a reader would:
 * numbered lists stay numbered, citations stay apart, headings stay
 * with their text, the headline is whole and dated, and the agent's
 * working stays in the notebook.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { buildReport, documentTitle, numericColumn, parseInline, readableMoney, withoutArithmetic, type ReportNode } from "../lib/report";
import { exportNotebookAsMarkdown, markdownCharts, proseForExport } from "../components/notebook/export";
import { pdfDocument } from "../components/notebook/export-pdf";
import { exportNotebookAsDocx } from "../components/notebook/export-docx";
import { slugify } from "../components/notebook/download";
import { chartBlocksFor } from "../lib/turn-to-block";
import type { StoredNotebook, StoredNotebookBlockQuery } from "../lib/storage";

const here = path.dirname(fileURLToPath(import.meta.url));
const block = (name: string): StoredNotebookBlockQuery =>
  JSON.parse(readFileSync(path.join(here, "fixtures", `${name}.json`), "utf8"));

const LIST_ANSWER = [
  "Three steps the office took:",
  "",
  "1. Filed the claim.",
  "2. Booked the charter.",
  "3. Published the record.",
  "",
  "- one bullet",
  "- another",
].join("\n");

function notebook(question: StoredNotebookBlockQuery, extra: Partial<StoredNotebook> = {}): StoredNotebook {
  return { id: "n", title: "Notebook", createdAt: "", updatedAt: "", blocks: [question, ...chartBlocksFor(question)], ...extra };
}

function withAnswer(text: string, question = "What happened?"): StoredNotebookBlockQuery {
  return { type: "query", id: "q", question, conversationId: "c", state: "done", result: { assistantText: text, sql: "", rows: [], packageIds: [] } };
}

/** One file out of a .docx (a zip), without a zip library. */
function unzip(bytes: Uint8Array, name: string): string {
  const buf = Buffer.from(bytes);
  for (let i = 0; i + 30 < buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8);
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const file = buf.toString("utf8", i + 30, i + 30 + nameLen);
    const start = i + 30 + nameLen + extraLen;
    if (file === name) {
      const data = buf.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    }
  }
  throw new Error(`${name} not in the archive`);
}

// ---------------------------------------------------------------------------
// Ordered lists
// ---------------------------------------------------------------------------

test("ordered lists stay ordered in the document model", () => {
  const report = buildReport(notebook(withAnswer(LIST_ANSWER)));
  const lists = report.nodes.filter((n): n is Extract<ReportNode, { kind: "list" }> => n.kind === "list");
  assert.equal(lists.length, 2);
  assert.equal(lists[0].ordered, true);
  assert.equal(lists[0].start, 1);
  assert.equal(lists[0].items.length, 3);
  assert.equal(lists[1].ordered, false);
});

test("PDF: numbered items are an ol, bullets a ul", () => {
  const def = pdfDocument(buildReport(notebook(withAnswer(LIST_ANSWER))), new Map());
  const content = def.content as Record<string, unknown>[];
  const ol = content.find((c) => "ol" in c);
  assert.ok(ol, "an ol");
  assert.equal((ol.ol as unknown[]).length, 3);
  assert.ok(content.some((c) => "ul" in c));
});

test("Word: numbered items use a decimal numbering, headings keep with their text", async () => {
  const report = buildReport(notebook(withAnswer(LIST_ANSWER)));
  const blob = await exportNotebookAsDocx(report);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const numbering = unzip(bytes, "word/numbering.xml");
  assert.match(numbering, /<w:numFmt w:val="decimal"\/>/);
  assert.match(numbering, /<w:lvlText w:val="%1\."\/>/);
  const doc = unzip(bytes, "word/document.xml");
  // The decimal definition's numbers, and the paragraphs that use them.
  const decimalAbstract = /<w:abstractNum [^>]*w:abstractNumId="(\d+)"[^>]*>(?:(?!<\/w:abstractNum>)[\s\S])*w:val="decimal"/.exec(numbering)?.[1];
  assert.ok(decimalAbstract);
  const nums = Array.from(numbering.matchAll(/<w:num w:numId="(\d+)"[^>]*><w:abstractNumId w:val="(\d+)"\/>/g))
    .filter((m) => m[2] === decimalAbstract)
    .map((m) => m[1]);
  const numbered = Array.from(doc.matchAll(/<w:numId w:val="(\d+)"\/>/g)).filter((m) => nums.includes(m[1]));
  assert.equal(numbered.length, 3, "three numbered paragraphs");
  const styles = unzip(bytes, "word/styles.xml");
  const heading2 = /<w:style[^>]*w:styleId="Heading2"[\s\S]*?<\/w:style>/.exec(styles)?.[0] ?? "";
  assert.match(heading2, /<w:keepNext\/>/);
  assert.match(doc, /Prepared [A-Z][a-z]+ \d{1,2}, \d{4}/);
});

// ---------------------------------------------------------------------------
// Citations, arithmetic, figures
// ---------------------------------------------------------------------------

test("adjacent citations keep a separator", () => {
  const text = (s: string) => parseInline(s).map((r) => r.text).join("");
  assert.equal(
    text("claims.[[2024-25 fiscal disclosure JSON](https://a.ca/1)][[2025-26 fiscal disclosure JSON](https://a.ca/2)][[Ontario disclosure page](https://a.ca/3)] Next"),
    "claims. (2024-25 fiscal disclosure JSON; 2025-26 fiscal disclosure JSON; Ontario disclosure page) Next",
  );
  const links = parseInline("x[[A](https://a.ca)][[B](https://b.ca)]").filter((r) => r.link);
  assert.deepEqual(links.map((l) => l.link), ["https://a.ca", "https://b.ca"]);
  assert.equal(
    proseForExport("Total.[[A](https://a.ca)][[B](https://b.ca)]"),
    "Total. ([A](https://a.ca); [B](https://b.ca))",
  );
});

test("the agent's Arithmetic: line stays out of every export", () => {
  const q = block("block-ford-travel");
  const nb = notebook(q, { title: "Ford" });
  assert.match(q.result!.assistantText, /Arithmetic:/);
  assert.doesNotMatch(JSON.stringify(buildReport(nb).nodes), /Arithmetic/);
  assert.doesNotMatch(exportNotebookAsMarkdown(nb), /Arithmetic/);
  // The sentence before it is kept.
  assert.match(exportNotebookAsMarkdown(nb), /disclosed amounts on Ford’s own records\./);
  assert.equal(withoutArithmetic("Up 3%. Arithmetic: 1.5 + 1.5 = 3.0. Done."), "Up 3%. Done.");
});

test("very large dollar figures read in words in running text, not in tables", () => {
  assert.equal(readableMoney("about $35,461,551,745.10 in all"), "about $35.5 billion in all");
  assert.equal(readableMoney("$97,524,000"), "$97.5 million");
  assert.equal(readableMoney("$6,238.53"), "$6,238.53");
  assert.equal(readableMoney("$1.2 billion"), "$1.2 billion");
  const md = proseForExport("Total $20,471,437,366.47.\n\n| Dept | $ |\n|---|---:|\n| ISC | $20,471,437,366.47 |");
  assert.match(md, /^Total \$20\.5 billion\./);
  assert.match(md, /\| ISC \| \$20,471,437,366\.47 \|/);
});

test("one edited text cell does not flip a numeric column's alignment", () => {
  const rows = [["A", "$20,471,437,366.47"], ["B", "$11,547,376,695.71"], ["C", "$1.8 billion"], ["D", "about two"], ["E", "$1,524,044,039.52"]];
  assert.equal(numericColumn(rows, 1), true);
  assert.equal(numericColumn(rows, 0), false);
});

// ---------------------------------------------------------------------------
// Headline, date, file name
// ---------------------------------------------------------------------------

test("the headline is whole and dated; the file name is cut between words", () => {
  const q = withAnswer("Fine.", "What travel and hospitality expenses has Ontario Premier Doug Ford's office disclosed for 2025, by quarter?");
  const nb = notebook(q, { title: "What travel and hospitality expenses has Ontario Premier Do…" });
  assert.equal(documentTitle(nb), q.question);
  const report = buildReport(nb);
  assert.equal(report.title, q.question);
  assert.match(report.prepared, /^Prepared [A-Z][a-z]+ \d{1,2}, \d{4}$/);
  const def = pdfDocument(report, new Map());
  const content = def.content as { text?: unknown }[];
  assert.equal(content[0].text, q.question);
  assert.equal(content[1].text, report.prepared);
  assert.doesNotMatch(slugify(report.title), /…/);
  assert.ok(slugify("a ".repeat(80) + "extraordinarily").length <= 100);
  assert.doesNotMatch(slugify("word ".repeat(30)), /-wor$/);
  assert.match(exportNotebookAsMarkdown(nb), /^# What travel and hospitality expenses has Ontario Premier Doug Ford's office disclosed for 2025, by quarter\?\n\n_Prepared /);
});

test("PDF: a heading at the foot of a page moves to the next", () => {
  const def = pdfDocument(buildReport(notebook(withAnswer("## Section\n\nText"))), new Map());
  const pb = def.pageBreakBefore as (n: unknown, q: { getFollowingNodesOnPage: () => unknown[] }) => boolean;
  assert.equal(pb({ headlineLevel: 3, startPosition: { verticalRatio: 0.5 } }, { getFollowingNodesOnPage: () => [] }), true);
  assert.equal(pb({ headlineLevel: 3, startPosition: { verticalRatio: 0.5 } }, { getFollowingNodesOnPage: () => [{}] }), false);
  assert.equal(pb({ startPosition: { verticalRatio: 0.95 } }, { getFollowingNodesOnPage: () => [] }), false);
  const content = def.content as { headlineLevel?: number }[];
  assert.ok(content.some((c) => c.headlineLevel));
});

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

test("Markdown refers to charts as PNG files with alt text, and drops the raw tool rows", () => {
  const q = block("block-cpi-yoy");
  const nb = notebook(q, { title: "CPI" });
  const md = exportNotebookAsMarkdown(nb);
  assert.doesNotMatch(md, /data:image/);
  const charts = markdownCharts(nb);
  assert.equal(charts.length, 1);
  assert.equal(charts[0].file, "cpi-chart-1.png");
  assert.match(md, /!\[Line chart: YoY CPI inflation[^\]]*\]\(cpi-chart-1\.png\)/);
  // The tool's 47 index rows are not printed; the answer's own table is.
  assert.doesNotMatch(md, /\| period \| value \|/);
  assert.match(md, /\| Month \| YoY CPI inflation \|/);
});
