// The migration runner's logic, with the database passed in so tests can
// drive it with a fake executor (tests/migrate.test.ts). The CLI wrapper is
// scripts/db-migrate.mjs. Design: docs/design/accounts-postgres.md §3.
//
// Rules:
// - files are web/db/migrations/NNNN_name.sql, numbered from 0001 with no gaps;
// - each file not yet in schema_migrations is applied in its own transaction,
//   and its SHA-256 is recorded in the same transaction;
// - an applied file whose bytes changed, or that disappeared, FAILS the run.
//   Nothing is re-applied silently.
// - the whole run holds a Postgres advisory lock, so two operators can't
//   apply the same file at once.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
// Arbitrary constant; any 64-bit integer unique to this runner.
export const LOCK_KEY = 7_340_211_902;

export const BOOTSTRAP_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    text PRIMARY KEY,
  sha256      text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
)`;

export class MigrationError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "MigrationError";
    this.reason = reason;
  }
}

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Every file in `dir`, checked for name and numbering, in order. */
export function readMigrations(dir) {
  const names = readdirSync(dir).filter((n) => n.endsWith(".sql")).sort();
  const files = names.map((filename) => {
    const sql = readFileSync(path.join(dir, filename), "utf8");
    return { filename, sql, sha256: sha256Hex(sql) };
  });
  checkNumbering(files.map((f) => f.filename));
  return files;
}

export function checkNumbering(filenames) {
  filenames.forEach((name, i) => {
    const m = MIGRATION_NAME.exec(name);
    if (!m) {
      throw new MigrationError("bad_name", `${name}: migrations are named NNNN_lower_snake.sql`);
    }
    const want = String(i + 1).padStart(4, "0");
    if (m[1] !== want) {
      throw new MigrationError("not_contiguous", `${name}: expected number ${want} (no gaps, no repeats)`);
    }
  });
}

/**
 * Which files to apply, given what the database says was applied.
 * Throws if an applied file changed or is missing locally.
 */
export function plan(files, applied) {
  const local = new Map(files.map((f) => [f.filename, f]));
  for (const [filename, sha] of applied) {
    const f = local.get(filename);
    if (!f) {
      throw new MigrationError(
        "applied_file_missing",
        `${filename} is recorded as applied but is not in db/migrations/. Refusing to continue.`,
      );
    }
    if (f.sha256 !== sha) {
      throw new MigrationError(
        "applied_file_changed",
        `${filename} changed after it was applied (recorded ${sha.slice(0, 12)}…, now ${f.sha256.slice(0, 12)}…). ` +
          "Write a new migration instead of editing an applied one.",
      );
    }
  }
  return files.filter((f) => !applied.has(f.filename));
}

/**
 * Apply pending migrations. `db.query(text, params?)` must run on ONE
 * session (the advisory lock and transactions are per session).
 * Returns the filenames applied, in order.
 */
export async function migrate(db, files, log = () => {}) {
  await db.query(BOOTSTRAP_SQL);
  await db.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    // Read after taking the lock: another run may have just finished.
    const { rows } = await db.query("SELECT filename, sha256 FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.filename, r.sha256]));
    const pending = plan(files, applied);
    if (pending.length === 0) {
      log("nothing to apply");
      return [];
    }
    const done = [];
    for (const f of pending) {
      await db.query("BEGIN");
      try {
        await db.query(f.sql);
        await db.query("INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)", [
          f.filename,
          f.sha256,
        ]);
        await db.query("COMMIT");
      } catch (err) {
        await db.query("ROLLBACK");
        throw new MigrationError("apply_failed", `${f.filename} failed and was rolled back: ${err?.message ?? err}`);
      }
      log(`applied ${f.filename} (${f.sha256.slice(0, 12)}…)`);
      done.push(f.filename);
    }
    return done;
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}
