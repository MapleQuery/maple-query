// The migration runner (scripts/migrate-core.mjs) against a fake executor,
// plus the structural rules every file in db/migrations/ must follow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error: plain .mjs module without type declarations
import * as core from "../scripts/migrate-core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, "../db/migrations");

type File = { filename: string; sql: string; sha256: string };

function file(filename: string, sql: string): File {
  return { filename, sql, sha256: core.sha256Hex(sql) };
}

/** A pretend single-session Postgres: records statements, keeps schema_migrations in memory. */
function fakeDb(opts: { applied?: Map<string, string>; failOn?: string } = {}) {
  const applied = opts.applied ?? new Map<string, string>();
  const log: string[] = [];
  let pendingInsert: [string, string] | null = null;
  let inTx = false;
  let locked = false;
  return {
    log,
    applied,
    get locked() {
      return locked;
    },
    async query(text: string, params: unknown[] = []) {
      log.push(text.split("\n")[0]);
      if (text.startsWith("SELECT pg_advisory_lock")) locked = true;
      else if (text.startsWith("SELECT pg_advisory_unlock")) locked = false;
      else if (text === "BEGIN") inTx = true;
      else if (text === "COMMIT") {
        if (pendingInsert) applied.set(...pendingInsert);
        pendingInsert = null;
        inTx = false;
      } else if (text === "ROLLBACK") {
        pendingInsert = null;
        inTx = false;
      } else if (text.startsWith("SELECT filename, sha256")) {
        return { rows: [...applied].map(([filename, sha256]) => ({ filename, sha256 })) };
      } else if (text.startsWith("INSERT INTO schema_migrations")) {
        assert.ok(inTx, "the record must be written inside the file's transaction");
        pendingInsert = [String(params[0]), String(params[1])];
      } else if (opts.failOn && text === opts.failOn) {
        throw new Error("syntax error at or near BOOM");
      }
      return { rows: [] };
    },
  };
}

test("applies pending files in order, each in its own transaction, and records their hashes", async () => {
  const files = [file("0001_a.sql", "CREATE TABLE IF NOT EXISTS a (x int);"), file("0002_b.sql", "CREATE TABLE IF NOT EXISTS b (x int);")];
  const db = fakeDb();
  const done = await core.migrate(db, files);
  assert.deepEqual(done, ["0001_a.sql", "0002_b.sql"]);
  assert.equal(db.applied.get("0001_a.sql"), files[0].sha256);
  assert.equal(db.applied.get("0002_b.sql"), files[1].sha256);
  const begins = db.log.filter((l) => l === "BEGIN").length;
  assert.equal(begins, 2);
  assert.equal(db.locked, false, "the advisory lock is released");
});

test("running twice applies nothing the second time", async () => {
  const files = [file("0001_a.sql", "CREATE TABLE IF NOT EXISTS a (x int);")];
  const db = fakeDb();
  assert.deepEqual(await core.migrate(db, files), ["0001_a.sql"]);
  const lines: string[] = [];
  assert.deepEqual(await core.migrate(db, files, (l: string) => lines.push(l)), []);
  assert.deepEqual(lines, ["nothing to apply"]);
});

test("skips applied files and applies only the new one", async () => {
  const a = file("0001_a.sql", "CREATE TABLE IF NOT EXISTS a (x int);");
  const b = file("0002_b.sql", "CREATE TABLE IF NOT EXISTS b (x int);");
  const db = fakeDb({ applied: new Map([[a.filename, a.sha256]]) });
  assert.deepEqual(await core.migrate(db, [a, b]), ["0002_b.sql"]);
  assert.ok(!db.log.includes(a.sql), "an applied file is never re-run");
});

test("a changed applied file fails the run before anything is applied", async () => {
  const a = file("0001_a.sql", "CREATE TABLE IF NOT EXISTS a (x int);");
  const b = file("0002_b.sql", "CREATE TABLE IF NOT EXISTS b (x int);");
  const db = fakeDb({ applied: new Map([[a.filename, core.sha256Hex("something else")]]) });
  await assert.rejects(core.migrate(db, [a, b]), (e: { reason?: string }) => e.reason === "applied_file_changed");
  assert.ok(!db.applied.has(b.filename));
  assert.equal(db.locked, false, "the lock is released on failure too");
});

test("an applied file missing locally fails the run", async () => {
  const db = fakeDb({ applied: new Map([["0001_gone.sql", "ab"]]) });
  await assert.rejects(core.migrate(db, []), (e: { reason?: string }) => e.reason === "applied_file_missing");
});

test("a failing file is rolled back and not recorded; later files are not attempted", async () => {
  const a = file("0001_a.sql", "BOOM");
  const b = file("0002_b.sql", "CREATE TABLE IF NOT EXISTS b (x int);");
  const db = fakeDb({ failOn: "BOOM" });
  await assert.rejects(core.migrate(db, [a, b]), (e: { reason?: string }) => e.reason === "apply_failed");
  assert.equal(db.applied.size, 0);
  assert.ok(db.log.includes("ROLLBACK"));
  assert.ok(!db.log.includes(b.sql));
});

test("filenames must be NNNN_name.sql, numbered from 0001 with no gaps", () => {
  assert.doesNotThrow(() => core.checkNumbering(["0001_a.sql", "0002_b.sql"]));
  assert.throws(() => core.checkNumbering(["0001_a.sql", "0003_c.sql"]), /expected number 0002/);
  assert.throws(() => core.checkNumbering(["0002_a.sql"]), /expected number 0001/);
  assert.throws(() => core.checkNumbering(["0001_a.sql", "0001_b.sql"]), /expected number 0002/);
  assert.throws(() => core.checkNumbering(["1_a.sql"]), /NNNN_lower_snake/);
  assert.throws(() => core.checkNumbering(["0001_Add-Thing.sql"]), /NNNN_lower_snake/);
});

// ---- Structural: the real migration files ----

const realFiles = readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort();

test("db/migrations/ is non-empty and contiguously numbered", () => {
  assert.ok(realFiles.length > 0);
  assert.doesNotThrow(() => core.readMigrations(MIGRATIONS));
});

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

for (const name of realFiles) {
  test(`${name}: every CREATE/DROP is guarded with IF [NOT] EXISTS`, () => {
    const sql = stripComments(readFileSync(path.join(MIGRATIONS, name), "utf8"));
    const creates = sql.match(/\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|SCHEMA|SEQUENCE|VIEW|EXTENSION|TYPE|FUNCTION)\b[^;]*?(?=\(|;|\bAS\b|\bON\b)/gi) ?? [];
    assert.ok(creates.length > 0 || /\bALTER\b/i.test(sql), `${name} creates nothing`);
    for (const stmt of creates) {
      assert.match(stmt, /IF\s+NOT\s+EXISTS|OR\s+REPLACE/i, `${name}: unguarded "${stmt.trim()}"`);
    }
    for (const stmt of sql.match(/\bDROP\s+\w+[^;]*/gi) ?? []) {
      assert.match(stmt, /IF\s+EXISTS/i, `${name}: unguarded "${stmt.trim()}"`);
    }
    for (const stmt of sql.match(/\bALTER\s+TABLE[^;]*\bADD\s+COLUMN\b[^;]*/gi) ?? []) {
      assert.match(stmt, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS/i, `${name}: unguarded "${stmt.trim()}"`);
    }
  });

  test(`${name}: no transaction control (the runner wraps each file)`, () => {
    const sql = stripComments(readFileSync(path.join(MIGRATIONS, name), "utf8"));
    assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT|ROLLBACK)\b/im);
  });
}
