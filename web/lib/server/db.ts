/**
 * The one place the web app opens a database connection.
 *
 * `@neondatabase/serverless` over HTTP: each query is one HTTPS request and
 * no connection is held, which suits serverless functions and Neon's
 * scale-to-zero. Plain SQL, no ORM (docs/design/accounts-postgres.md).
 *
 * Server-only. tests/db-structure.test.ts fails if the driver is imported
 * anywhere outside lib/server/ and scripts/, or if a "use client" module
 * imports lib/server/.
 */
import { neon } from "@neondatabase/serverless";

/** What the repository needs from a database: run one statement, get rows. */
export interface Db {
  query<Row = Record<string, unknown>>(text: string, params?: unknown[]): Promise<Row[]>;
}

let cached: Db | null = null;

/** The app's database (pooled `DATABASE_URL`), or null when accounts aren't configured. */
export function getDb(): Db | null {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  cached = dbFromUrl(url);
  return cached;
}

export function dbFromUrl(url: string): Db {
  const sql = neon(url);
  return {
    async query<Row>(text: string, params: unknown[] = []) {
      return (await sql.query(text, params)) as Row[];
    },
  };
}

/**
 * Why a query failed, in the words the API will use (design §8):
 * `db_suspended` when Neon's free-plan compute or egress limit is hit,
 * `db_unavailable` for timeouts, network errors and 5xx. Anything else
 * (a constraint, a bad statement) is a bug and is rethrown by callers.
 */
export type DbOutage = "db_suspended" | "db_unavailable";

export function classifyDbError(err: unknown): DbOutage | null {
  const e = err as { code?: unknown; status?: unknown; name?: unknown; message?: unknown } | null;
  if (!e || typeof e !== "object") return null;
  const code = typeof e.code === "string" ? e.code : "";
  const status = typeof e.status === "number" ? e.status : 0;
  const message = typeof e.message === "string" ? e.message : "";
  // 53000 = insufficient_resources (compute quota); HTTP 402 = egress quota.
  if (code === "53000" || status === 402) return "db_suspended";
  if (code.startsWith("08") || code === "57P01" || code === "57P03") return "db_unavailable";
  if (status >= 500) return "db_unavailable";
  if (e.name === "AbortError" || e.name === "TimeoutError") return "db_unavailable";
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up/i.test(message)) return "db_unavailable";
  return null;
}
