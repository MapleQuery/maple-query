/**
 * Share links (docs/design/accounts-postgres.md §5), owner side.
 *
 * | Route | Does |
 * |---|---|
 * | `GET /api/shares?notebookId=` | The notebook's links: `id` (the token's SHA-256), dates, `revokedAt` |
 * | `POST /api/shares` `{notebookId}` | New link: 32 random bytes → token, returned once with its URL |
 * | `POST /api/shares/:id` `{notebookId}` | "Update shared copy": new snapshot, same URL |
 * | `DELETE /api/shares/:id` | Revoke (idempotent) |
 *
 * The snapshot is always made here, from the account's copy of the
 * notebook, by `projectForShare`: the client can't put anything else in
 * a share. Only the token's hash is stored; the token can't be shown
 * again.
 */
import { randomBytes } from "node:crypto";
import { projectForShare } from "../share";
import { migrateNotebook } from "../notebook-schema";
import { isUuid, sha256Hex } from "./envelope";
import type { Repo } from "./repo";
import { assertSameOrigin, json, log, withDb, type OwnerSource } from "./http";

export interface ShareApiDeps {
  owner: OwnerSource;
  repo: () => Repo;
}

const HASH = /^[0-9a-f]{64}$/;

async function notebookIdFrom(req: Request): Promise<string | null> {
  try {
    const body = (await req.json()) as { notebookId?: unknown };
    return typeof body?.notebookId === "string" && isUuid(body.notebookId) ? body.notebookId : null;
  } catch {
    return null;
  }
}

async function snapshotOf(repo: Repo, ownerId: string, notebookId: string): Promise<string | null> {
  const d = await repo.get(ownerId, "notebooks", notebookId);
  if (!d || d.deletedAt) return null;
  return JSON.stringify(projectForShare(migrateNotebook(d.doc).notebook));
}

export function shareHandlers(deps: ShareApiDeps) {
  return {
    async list(req: Request): Promise<Response> {
      return withDb("shares.list", async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const id = new URL(req.url).searchParams.get("notebookId") ?? "";
        const items = await deps.repo().listShares(who.ownerId, id);
        return json(200, { items: items.map(({ tokenSha256, ...rest }) => ({ id: tokenSha256, ...rest })) });
      });
    },

    async create(req: Request): Promise<Response> {
      const bad = assertSameOrigin(req, { body: true });
      if (bad) return bad;
      return withDb("shares.create", async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const notebookId = await notebookIdFrom(req);
        if (!notebookId) return json(422, { reason: "bad_id" });
        const repo = deps.repo();
        const snapshot = await snapshotOf(repo, who.ownerId, notebookId);
        if (!snapshot) return json(404, { reason: "not_found" });
        const token = randomBytes(32).toString("base64url");
        const id = sha256Hex(token);
        const r = await repo.createShare(who.ownerId, notebookId, id, snapshot);
        if (r.status === "not_found") return json(404, { reason: "not_found" });
        if (r.status === "rejected") {
          log("share_rejected", { owner_id: who.ownerId, id: notebookId, reason: r.reason });
          return json(422, { reason: r.reason });
        }
        log("share_created", { owner_id: who.ownerId, id: notebookId });
        return json(200, { id, token, url: `${new URL(req.url).origin}/s/${token}` });
      });
    },

    async update(req: Request, shareId: string): Promise<Response> {
      const bad = assertSameOrigin(req, { body: true });
      if (bad) return bad;
      return withDb("shares.update", async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const notebookId = await notebookIdFrom(req);
        if (!notebookId || !HASH.test(shareId)) return json(422, { reason: "bad_id" });
        const repo = deps.repo();
        // The link must belong to this notebook: a snapshot of another one can't go under it.
        const mine = (await repo.listShares(who.ownerId, notebookId)).some((s) => s.tokenSha256 === shareId && !s.revokedAt);
        if (!mine) return json(404, { reason: "not_found" });
        const snapshot = await snapshotOf(repo, who.ownerId, notebookId);
        if (!snapshot) return json(404, { reason: "not_found" });
        const ok = await repo.updateShareSnapshot(who.ownerId, shareId, snapshot);
        return ok ? json(200, { updated: true }) : json(422, { reason: "too_large" });
      });
    },

    async revoke(req: Request, shareId: string): Promise<Response> {
      const bad = assertSameOrigin(req);
      if (bad) return bad;
      return withDb("shares.revoke", async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        if (!HASH.test(shareId)) return json(404, { reason: "not_found" });
        const ok = await deps.repo().revokeShare(who.ownerId, shareId);
        return ok ? json(200, { revoked: true }) : json(404, { reason: "not_found" });
      });
    },
  };
}

export type ShareHandlers = ReturnType<typeof shareHandlers>;
