/**
 * `requireUser`: the only way an account API route learns the owner id.
 * Session (Neon Auth cookie) → `app_users.id`, created lazily.
 */
import { authSettings, currentUser } from "./auth";
import { getDb } from "./db";
import { createRepo, type Repo } from "./repo";
import { json, type Owner } from "./http";

export async function requireUser(): Promise<Owner> {
  if (!authSettings()) return { ok: false, response: json(404, { reason: "accounts_off" }) };
  const user = await currentUser();
  if (!user) return { ok: false, response: json(401, { reason: "signed_out" }) };
  const db = getDb();
  if (!db) return { ok: false, response: json(503, { reason: "db_unavailable" }) };
  const row = await createRepo(db).ensureAppUser(user.authUserId);
  if (row.deleting) return { ok: false, response: json(403, { reason: "account_deleting" }) };
  return { ok: true, ownerId: row.id };
}

/** The repository on the app database. Throws if accounts are unconfigured (requireUser runs first). */
export function appRepo(): Repo {
  const db = getDb();
  if (!db) throw Object.assign(new Error("DATABASE_URL is not set"), { status: 503 });
  return createRepo(db);
}
