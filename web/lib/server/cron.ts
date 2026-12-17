/**
 * The daily trash purge (docs/design/accounts-postgres.md §4 "Trash").
 * Vercel Cron calls GET /api/cron/purge-trash with
 * `Authorization: Bearer $CRON_SECRET`. Anything else is refused, and so
 * is every request when CRON_SECRET isn't set. Idempotent: it deletes
 * only by age, so a second run the same day deletes nothing.
 */
import { timingSafeEqual } from "node:crypto";
import type { Repo } from "./repo";
import { json, log, withDb } from "./http";

export function cronAuthorized(authorization: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 16 || !authorization) return false;
  const want = Buffer.from(`Bearer ${secret}`, "utf8");
  const got = Buffer.from(authorization, "utf8");
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function purgeTrashHandler(
  req: Request,
  deps: { secret: string | undefined; repo: () => Repo },
): Promise<Response> {
  if (!cronAuthorized(req.headers.get("authorization"), deps.secret)) {
    return json(401, { reason: "unauthorized" });
  }
  return withDb("cron.purge_trash", async () => {
    const deleted = await deps.repo().purgeTrash();
    log("trash_purged", { notebooks: deleted.notebooks, conversations: deleted.conversations });
    return json(200, { deleted });
  });
}
