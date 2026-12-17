// The public projection a share link stores (lib/share.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { FIELDS, projectForShare } from "../lib/share";
import { buildReport } from "../lib/report";
import type { StoredNotebook } from "../lib/storage";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Property names of an interface in lib/storage.ts, including what it extends there. */
function fieldsOf(name: string, src = ts.createSourceFile("s.ts", readFileSync(path.join(root, "lib/storage.ts"), "utf8"), ts.ScriptTarget.Latest, true)): string[] {
  let out: string[] = [];
  src.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === name) {
      for (const m of n.members) if (m.name) out.push(m.name.getText(src));
      for (const h of n.heritageClauses ?? []) for (const t of h.types) out = out.concat(fieldsOf(t.expression.getText(src), src));
    }
  });
  return out;
}

/** Fields of `result` on a query block (an inline type). */
function resultFields(): string[] {
  const src = ts.createSourceFile("s.ts", readFileSync(path.join(root, "lib/storage.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  let out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isPropertySignature(n) && n.name.getText(src) === "result" && n.type && ts.isTypeLiteralNode(n.type)) {
      out = n.type.members.map((m) => m.name!.getText(src));
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

test("every stored notebook field has a share decision", () => {
  const cases: [string, string[]][] = [
    ["notebook", fieldsOf("StoredNotebook")],
    ["prose", fieldsOf("StoredNotebookBlockProse")],
    ["query", fieldsOf("StoredNotebookBlockQuery")],
    ["chart", fieldsOf("StoredNotebookBlockChart")],
    ["result", resultFields()],
  ];
  for (const [kind, fields] of cases) {
    assert.ok(fields.length > 2, `${kind}: parsed fields`);
    const decided = FIELDS[kind as keyof typeof FIELDS] as Record<string, string>;
    const missing = fields.filter((f) => !(f in decided));
    assert.deepEqual(missing, [], `${kind}: add these to FIELDS in lib/share.ts with keep/drop/transform`);
  }
});

const ORIGINAL = "Grants rose to $5M ([table 18-10-0005-01](https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000501)).\n\nA private aside.";

const nb: StoredNotebook = {
  schemaVersion: 2,
  id: "nb-1",
  title: "Grants",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-17T00:00:00Z",
  source: { conversationId: "conv-secret", title: "Chat" },
  blocks: [
    { id: "p1", type: "prose", markdown: "Intro" },
    { id: "p2", type: "prose", markdown: "Hidden note", hidden: true },
    {
      id: "q1",
      type: "query",
      question: "How much in grants?",
      conversationId: "conv-secret",
      state: "done",
      scopePackageIds: ["pkg"],
      suggestions: [{ question: "Next?", package_ids: [] } as never],
      autoRun: true,
      errorMessage: "old error",
      editedText: "Grants rose to about $5 million.\n\nA private aside.",
      hiddenChunks: ["A private aside."],
      answerNo: 2,
      versions: [{ n: 1, question: "How much in grants?", result: { assistantText: "first answer", sql: "", rows: [], packageIds: [] } }],
      result: {
        assistantText: ORIGINAL,
        sql: "SELECT 1",
        rows: [{ year: 2024, total: 5 }],
        packageIds: ["pkg"],
        sources: [
          { tableId: "18-10-0005-01", title: "CPI", url: "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000501" },
          { tableId: "99-99-9999-01", title: "Not cited", url: "https://example.gc.ca/other" },
        ],
      },
    },
    {
      id: "q2",
      type: "query",
      question: "Hidden question",
      conversationId: "conv-secret",
      state: "done",
      hidden: true,
      result: { assistantText: "hidden answer text", sql: "SELECT 2", rows: [{ a: 1, b: 2 }], packageIds: [] },
    },
    { id: "q3", type: "query", question: "Also hidden, uncharted", conversationId: "c", state: "done", hidden: true },
    { id: "c1", type: "chart", sourceBlockId: "q2", detached: true },
  ],
};

test("projectForShare keeps the document as exported and drops everything private", () => {
  const p = projectForShare(nb);
  const text = JSON.stringify(p);
  for (const secret of ["conv-secret", "Hidden note", "first answer", "hidden answer text", "old error", "Next?", "A private aside.", "Also hidden", "nb-1", "2026-12-17"]) {
    assert.ok(!text.includes(secret), `leaked: ${secret}`);
  }
  // The original wording of the edited answer is gone; the edit is shown and marked.
  assert.ok(!text.includes("Grants rose to $5M"));
  const q1 = p.blocks.find((b) => b.id === "q1");
  assert.ok(q1 && q1.type === "query");
  assert.equal(q1.result?.assistantText, "Grants rose to about $5 million.");
  assert.deepEqual(q1.shared, { edited: true });
  // Sources: the ones the original answer cited, frozen.
  assert.deepEqual(q1.result?.sources?.map((s) => s.tableId), ["18-10-0005-01"]);
  // A hidden question a kept chart draws from keeps only its data.
  const q2 = p.blocks.find((b) => b.id === "q2");
  assert.ok(q2 && q2.type === "query");
  assert.equal(q2.hidden, true);
  assert.equal(q2.question, "");
  assert.deepEqual(q2.result?.rows, [{ a: 1, b: 2 }]);
  assert.deepEqual(p.blocks.map((b) => b.id), ["p1", "q1", "q2", "c1"]);
  // Idempotent: projecting a projection changes nothing but the edited mark's basis.
  assert.deepEqual(projectForShare(p).blocks.map((b) => b.id), p.blocks.map((b) => b.id));
});

test("the shared copy builds the same document an export would (edited mark, frozen sources)", () => {
  const report = buildReport(projectForShare(nb));
  const notes = report.nodes.filter((n) => n.kind === "note").map((n) => (n as { text: string }).text);
  assert.ok(notes.some((t) => t.startsWith("Sources: Statistics Canada, CPI")));
  assert.ok(!notes.some((t) => t.includes("Not cited")));
  assert.ok(notes.some((t) => t.startsWith("Edited in this notebook")));
  assert.ok(report.nodes.some((n) => n.kind === "chart" || n.kind === "table"), "the chart of the hidden question still draws");
  assert.ok(!JSON.stringify(report).includes("Hidden question"));
});
