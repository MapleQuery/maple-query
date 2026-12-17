/**
 * Shared pieces for the account API routes (docs/design/accounts-postgres.md §4, §6).
 *
 * - `assertSameOrigin`: every mutating route calls it first
 *   (tests/api-structure.test.ts checks). Cross-site requests already
 *   arrive without the SameSite=Lax session cookie; this also refuses a
 *   missing or foreign `Origin` and a body that isn't JSON.
 * - Owner ids come only from the session (`OwnerSource`), never from the
 *   request URL or body.
 * - Database outages become `503 {reason: "db_unavailable" | "db_suspended"}`;
 *   anything else is a bug and surfaces as a 500 with the error logged.
 */
import { classifyDbError } from "./db";

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** One structured log line. Never pass documents, emails or tokens. */
export function log(event: string, fields: Record<string, string | number | boolean | null | undefined>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * null when the request may proceed, or the 403/415 to return.
 * `Origin` must equal the origin the request was addressed to.
 */
export function assertSameOrigin(req: Request, opts: { body?: boolean } = {}): Response | null {
  const origin = req.headers.get("origin");
  const self = new URL(req.url).origin;
  const forwardedHost = req.headers.get("x-forwarded-host");
  const forwardedProto = req.headers.get("x-forwarded-proto") ?? "https";
  const allowed = new Set([self]);
  if (forwardedHost) allowed.add(`${forwardedProto}://${forwardedHost}`);
  if (!origin || !allowed.has(origin)) return json(403, { reason: "bad_origin" });
  if (opts.body) {
    const ct = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (ct !== "application/json") return json(415, { reason: "json_required" });
  }
  return null;
}

/** Who is asking, resolved from the session by the route (lib/server/session.ts). */
export type Owner =
  | { ok: true; ownerId: string }
  | { ok: false; response: Response };

export type OwnerSource = () => Promise<Owner>;

/** Run `fn`, turning database outages into 503s with a named reason. */
export async function withDb(what: string, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    const outage = classifyDbError(err);
    if (outage) {
      log("db_outage", { what, reason: outage });
      return json(503, { reason: outage }, { "Retry-After": "30" });
    }
    log("api_error", { what, error: err instanceof Error ? err.name : "unknown", message: err instanceof Error ? err.message.slice(0, 200) : null });
    return json(500, { reason: "internal" });
  }
}

/** `"12"` or `W/"12"` → 12; anything else → null. */
export function parseRevision(header: string | null): number | null {
  if (!header) return null;
  const m = /^(?:W\/)?"?(\d{1,15})"?$/.exec(header.trim());
  return m ? Number(m[1]) : null;
}

export function etag(revision: number): string {
  return `"${revision}"`;
}
