// Structural rules for database access (docs/design/accounts-postgres.md §6).
// These make the ownership rule mechanical:
//   1. every SQL statement in lib/server/repo.ts that names notebooks,
//      conversations or shares filters on owner_id, except in the two
//      allowlisted functions;
//   2. only lib/server/ and scripts/ import the database driver;
//   3. no "use client" module imports lib/server/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.join(root, "lib/server/repo.ts");

/** Functions allowed to touch user tables without owner_id, by name. */
const OWNERLESS_ALLOWLIST = new Set(["getSharedNotebook", "shareIsLive", "purgeTrash"]);
const USER_TABLES = /\b(notebooks|conversations|shares)\b|\$\{t\}/;
const SQL_VERB = /\b(SELECT|INSERT|UPDATE|DELETE)\b/;

type Statement = { text: string; fn: string; line: number };

/** Every template or string literal in repo.ts that reads as SQL, with its enclosing function. */
function sqlLiterals(file: string): Statement[] {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: Statement[] = [];
  const nameOf = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText(src);
    if (ts.isPropertyAssignment(n)) return n.name.getText(src);
    return null;
  };
  const visit = (n: ts.Node, fn: string) => {
    const name = nameOf(n);
    const here = name ?? fn;
    if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n)) {
      // Include the raw text of substitutions, so `${t}` and `${ACCOUNT_BYTES}` show.
      const text = n.getText(src);
      if (SQL_VERB.test(text) && USER_TABLES.test(text)) {
        out.push({ text, fn: here, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
      }
      return; // nested templates are part of this one
    }
    ts.forEachChild(n, (c) => visit(c, here));
  };
  visit(src, "<module>");
  return out;
}

test("repo.ts: every statement on notebooks, conversations or shares filters on owner_id", () => {
  const stmts = sqlLiterals(REPO);
  assert.ok(stmts.length >= 10, `expected the repository's statements, found ${stmts.length}`);
  const missing = stmts.filter((s) => !OWNERLESS_ALLOWLIST.has(s.fn) && !/\bowner_id\s*=\s*\$1\b/.test(s.text));
  assert.deepEqual(
    missing.map((s) => `${s.fn} (repo.ts:${s.line})`),
    [],
    "statements without `owner_id = $1`",
  );
  // The allowlist must name real functions, or it silently allows nothing (or everything).
  const fns = new Set(stmts.map((s) => s.fn));
  for (const name of OWNERLESS_ALLOWLIST) assert.ok(fns.has(name), `allowlisted ${name} not found in repo.ts`);
});

test("the structural check catches a statement without owner_id", () => {
  // Guard the guard: run the same extraction over a synthetic file.
  const tmp = path.join(root, "tests/.tmp-repo-probe.ts");
  writeFileSync(
    tmp,
    "export function leaky(db: any) { return db.query(`SELECT doc FROM notebooks WHERE id = $2`); }\n",
  );
  try {
    const stmts = sqlLiterals(tmp);
    assert.equal(stmts.length, 1);
    assert.equal(stmts[0].fn, "leaky");
    assert.doesNotMatch(stmts[0].text, /owner_id\s*=\s*\$1/);
  } finally {
    rmSync(tmp);
  }
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".next", ".git", "out", "build"].includes(name) || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

const sources = walk(root);

test("only lib/server/ and scripts/ import the database driver", () => {
  const allowed = [path.join(root, "lib/server") + path.sep, path.join(root, "scripts") + path.sep];
  const offenders = sources.filter((f) => {
    if (allowed.some((a) => f.startsWith(a))) return false;
    if (f === fileURLToPath(import.meta.url)) return false;
    return /from\s+["']@neondatabase\/serverless["']|require\(["']@neondatabase\/serverless["']\)/.test(
      readFileSync(f, "utf8"),
    );
  });
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), []);
});

test('no "use client" module imports lib/server/', () => {
  const offenders = sources.filter((f) => {
    const text = readFileSync(f, "utf8");
    if (!/^\s*["']use client["']/.test(text)) return false;
    return /from\s+["'](@\/lib\/server\/|(\.\.?\/)+(lib\/)?server\/)/.test(text);
  });
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), []);
});
