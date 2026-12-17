/**
 * `requireUser`: the only way an account API route learns the owner id.
 * Session (Neon Auth cookie) → `app_users.id`, created lazily. A
 * deletion that stopped halfway is finished here (account-api.ts).
 */
import { authSettings, currentUser, forgetAppUser } from "./auth";
import { deleteAuthUser } from "./neon-admin";
import { getDb } from "./db";
import { createRepo, type Repo } from "./repo";
import { resolveOwner, type AccountDeps } from "./account-api";
import type { Owner } from "./http";

export const accountDeps: AccountDeps = {
  enabled: () => authSettings() !== null,
  user: currentUser,
  repo: () => {
    const db = getDb();
    return db ? createRepo(db) : null;
  },
  deleteAuthUser: (id) => deleteAuthUser(id),
  forget: forgetAppUser,
};

export function requireUser(): Promise<Owner> {
  return resolveOwner(accountDeps);
}

/** The repository on the app database. Throws if accounts are unconfigured (requireUser runs first). */
export function appRepo(): Repo {
  const db = getDb();
  if (!db) throw Object.assign(new Error("DATABASE_URL is not set"), { status: 503 });
  return createRepo(db);
}
