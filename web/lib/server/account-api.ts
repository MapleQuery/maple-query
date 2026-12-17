/**
 * Delete my account (docs/design/accounts-postgres.md §6), and the owner
 * lookup every account route goes through, which finishes a deletion
 * that stopped halfway.
 *
 * Steps, each idempotent:
 * 1. Mark `app_users.deleted_at`: from now on every request answers 403
 *    `account_deleting` (no new writes).
 * 2. Delete every notebook, chat and share, trashed ones included.
 * 3. Delete the user from Neon Auth (user, sessions, linked accounts).
 * 4. The browser removes this account's synced copies (account page).
 *
 * If 2 or 3 fails, the account stays marked, and the next request from
 * that session (any account route) runs them again. The marked row is a
 * tombstone the daily purge removes after a day.
 *
 * `POST /api/account/delete` `{confirm: "<email>"}`: 200 `{deleted}`,
 * 422 `confirm_mismatch`, 502 `auth_delete_failed` (data already gone;
 * retry finishes it).
 */
import type { SessionUser } from "./auth";
import type { Repo } from "./repo";
import { assertSameOrigin, json, log, withDb, type Owner } from "./http";

type AccountRepo = Pick<Repo, "ensureAppUser" | "beginAccountDeletion" | "deleteAccountData">;

export interface AccountDeps {
  /** Sign-in configured at all (else 404 `accounts_off`). */
  enabled: () => boolean;
  user: () => Promise<SessionUser | null>;
  /** null: no database configured. */
  repo: () => AccountRepo | null;
  deleteAuthUser: (authUserId: string) => Promise<"deleted" | "gone" | "failed">;
  /** Drop per-instance caches keyed by the auth user. */
  forget?: (authUserId: string) => void;
}

/** Steps 2 and 3. True when both are done. */
async function finishDeletion(deps: AccountDeps, repo: AccountRepo, ownerId: string, authUserId: string): Promise<boolean> {
  const removed = await repo.deleteAccountData(ownerId);
  const auth = await deps.deleteAuthUser(authUserId);
  deps.forget?.(authUserId);
  log(auth === "failed" ? "account_delete_incomplete" : "account_deleted", {
    owner_id: ownerId,
    notebooks: removed.notebooks,
    conversations: removed.conversations,
    shares: removed.shares,
    auth,
  });
  return auth !== "failed";
}

/**
 * The owner of this request (requireUser in session.ts). A marked
 * account is finished here and answers 403 `account_deleting`.
 */
export async function resolveOwner(deps: AccountDeps): Promise<Owner> {
  if (!deps.enabled()) return { ok: false, response: json(404, { reason: "accounts_off" }) };
  const user = await deps.user();
  if (!user) return { ok: false, response: json(401, { reason: "signed_out" }) };
  const repo = deps.repo();
  if (!repo) return { ok: false, response: json(503, { reason: "db_unavailable" }) };
  const row = await repo.ensureAppUser(user.authUserId);
  if (row.deleting) {
    await finishDeletion(deps, repo, row.id, user.authUserId);
    return { ok: false, response: json(403, { reason: "account_deleting" }) };
  }
  return { ok: true, ownerId: row.id };
}

export function accountHandlers(deps: AccountDeps) {
  return {
    async remove(req: Request): Promise<Response> {
      const bad = assertSameOrigin(req, { body: true });
      if (bad) return bad;
      return withDb("account.delete", async () => {
        if (!deps.enabled()) return json(404, { reason: "accounts_off" });
        const user = await deps.user();
        if (!user) return json(401, { reason: "signed_out" });
        let confirm = "";
        try {
          const body = (await req.json()) as { confirm?: unknown };
          confirm = typeof body?.confirm === "string" ? body.confirm.trim().toLowerCase() : "";
        } catch {
          confirm = "";
        }
        if (!confirm || confirm !== user.email.trim().toLowerCase()) return json(422, { reason: "confirm_mismatch" });
        const repo = deps.repo();
        if (!repo) return json(503, { reason: "db_unavailable" });
        const row = await repo.ensureAppUser(user.authUserId);
        await repo.beginAccountDeletion(row.id);
        const done = await finishDeletion(deps, repo, row.id, user.authUserId);
        return done ? json(200, { deleted: true }) : json(502, { reason: "auth_delete_failed" });
      });
    },
  };
}
