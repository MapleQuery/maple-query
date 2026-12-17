#!/usr/bin/env node
// `pnpm db:migrate`: apply web/db/migrations/*.sql to the database at
// DATABASE_URL_UNPOOLED (a direct connection: the advisory lock and the
// per-file transactions need one session, which the pooled URL and the
// HTTP driver don't guarantee).
//
// An operator runs this by hand, before merging the PR that needs the
// migration. It never runs in the Vercel build. Runbook: docs/INFRA.md#neon-postgres.
// Safe to run twice: the second run prints "nothing to apply".
import { Client } from "@neondatabase/serverless";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, readMigrations } from "./migrate-core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, "../db/migrations");

const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) {
  console.error("db:migrate: DATABASE_URL_UNPOOLED is not set (see docs/INFRA.md#neon-postgres).");
  process.exit(2);
}

const files = readMigrations(dir);
const client = new Client({ connectionString: url });
client.on("error", (err) => console.error(`db:migrate: connection error: ${err.message}`));

let exitCode = 0;
try {
  await client.connect();
  const { rows } = await client.query("SELECT current_database() AS db, current_setting('server_version') AS v");
  // No host or credentials in the output: logs are shared, and the URL is a secret.
  console.log(`db:migrate: connected to database ${rows[0].db} (Postgres ${rows[0].v})`);
  const applied = await migrate(client, files, (line) => console.log(`db:migrate: ${line}`));
  console.log(`db:migrate: done, ${applied.length} applied, ${files.length} known`);
} catch (err) {
  console.error(`db:migrate: FAILED${err.reason ? ` (${err.reason})` : ""}: ${err.message}`);
  exitCode = 1;
} finally {
  await client.end();
}
process.exit(exitCode);
