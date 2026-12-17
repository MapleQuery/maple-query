/**
 * All SQL on user data lives here: one door (docs/design/accounts-postgres.md §6).
 *
 * - Every function on notebooks, conversations or shares takes `ownerId`
 *   first, and every statement filters on `owner_id`.
 *   tests/db-structure.test.ts parses this file and fails if a statement
 *   naming one of those tables lacks `owner_id`. Two functions are
 *   allowlisted by name: `getSharedNotebook` (looked up by token hash)
 *   and `purgeTrash` (the daily cron, which deletes by age only).
 * - `ownerId` is always `app_users.id`, which route handlers get from the
 *   session (`ensureAppUser`), never from a request body or URL.
 * - Keys are `(owner_id, id)`: someone else's notebook id finds nothing
 *   here, or creates a separate row in the caller's own namespace.
 *
 * Every write is safe to repeat: a retry of the same bytes is a no-op
 * (hash compare), creates are insert-if-absent, trash/restore/delete are
 * no-ops the second time.
 */
import {
  checkEnvelope,
  DOC_KINDS,
  isUuid,
  MAX_ACCOUNT_BYTES,
  MAX_ACTIVE_SHARES,
  MAX_DOC_BYTES,
  MAX_IMPORT_BATCH,
  MAX_ITEMS_PER_KIND,
  type DocKind,
  type RejectReason,
} from "./envelope";
import type { Db } from "./db";

export const TRASH_DAYS = 30;

export interface DocSummary {
  id: string;
  title: string;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
}

export interface StoredDoc extends DocSummary {
  schemaVersion: number;
  doc: unknown;
}

export type PutResult =
  | { status: "ok"; revision: number; noop: boolean }
  | { status: "conflict"; current: StoredDoc }
  | { status: "not_found" }
  | { status: "rejected"; reason: RejectReason };

export type ImportOutcome =
  | { id: string; result: "imported"; revision: number }
  | { id: string; result: "already_imported"; revision: number }
  | { id: string; result: "conflict"; revision: number }
  | { id: string; result: "rejected"; reason: RejectReason };

export type TrashResult =
  | { status: "ok"; revision: number }
  | { status: "conflict"; current: StoredDoc }
  | { status: "not_found" }
  | { status: "rejected"; reason: RejectReason };

export interface ShareSummary {
  tokenSha256: string;
  notebookId: string;
  snapshotAt: string;
  createdAt: string;
  revokedAt: string | null;
}

/** The table for a kind, from a fixed allowlist: never from input text. */
function table(kind: DocKind): "notebooks" | "conversations" {
  if (!DOC_KINDS.includes(kind)) throw new Error(`repo: unknown document kind ${String(kind)}`);
  return kind;
}

/** Bytes this account holds: documents (trash included) and share snapshots. $1 is the owner. */
const ACCOUNT_BYTES = `(
  (SELECT coalesce(sum(doc_bytes), 0) FROM notebooks WHERE owner_id = $1)
  + (SELECT coalesce(sum(doc_bytes), 0) FROM conversations WHERE owner_id = $1)
  + (SELECT coalesce(sum(snapshot_bytes), 0) FROM shares WHERE owner_id = $1)
)`;

const LIVE_OR_RECENT = `(deleted_at IS NULL OR deleted_at > now() - interval '${TRASH_DAYS} days')`;

type Row = Record<string, unknown>;

function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function toSummary(r: Row): DocSummary {
  return {
    id: String(r.id),
    title: String(r.title),
    revision: Number(r.revision),
    updatedAt: iso(r.updated_at),
    deletedAt: r.deleted_at == null ? null : iso(r.deleted_at),
  };
}

function toDoc(r: Row): StoredDoc {
  return { ...toSummary(r), schemaVersion: Number(r.schema_version), doc: r.doc };
}

export function createRepo(db: Db) {
  async function readCurrent(ownerId: string, kind: DocKind, id: string) {
    const t = table(kind);
    const rows = await db.query(
      `SELECT id, title, schema_version, doc, revision, updated_at, deleted_at,
              encode(doc_sha256, 'hex') AS sha256
         FROM ${t}
        WHERE owner_id = $1 AND id = $2 AND ${LIVE_OR_RECENT}`,
      [ownerId, id],
    );
    return rows[0] ?? null;
  }

  /** Why an insert guarded by the caps wrote nothing. */
  async function capReason(ownerId: string, kind: DocKind): Promise<RejectReason> {
    const t = table(kind);
    const rows = await db.query(
      `SELECT (SELECT count(*) FROM ${t} WHERE owner_id = $1 AND deleted_at IS NULL) AS items`,
      [ownerId],
    );
    return Number(rows[0]?.items ?? 0) >= MAX_ITEMS_PER_KIND ? "too_many_items" : "account_full";
  }

  /** Insert-if-absent under the caps. Returns the new revision, or null if nothing was written. */
  async function insertIfAbsent(
    ownerId: string,
    kind: DocKind,
    id: string,
    docJson: string,
    env: { title: string; schemaVersion: number; sha256: string; bytes: number; turnCount: number },
  ): Promise<number | null> {
    const t = table(kind);
    const chat = kind === "conversations";
    const rows = await db.query(
      `INSERT INTO ${t} (owner_id, id, title, schema_version, doc, doc_sha256, doc_bytes${chat ? ", turn_count" : ""})
       SELECT $1::uuid, $2::uuid, $3::text, $4::int, $5::jsonb, decode($6, 'hex'), $7::int${chat ? ", $8::int" : ""}
        WHERE (SELECT count(*) FROM ${t} WHERE owner_id = $1 AND deleted_at IS NULL) < ${MAX_ITEMS_PER_KIND}
          AND ${ACCOUNT_BYTES} + $7::int <= ${MAX_ACCOUNT_BYTES}
       ON CONFLICT (owner_id, id) DO NOTHING
       RETURNING revision`,
      chat
        ? [ownerId, id, env.title, env.schemaVersion, docJson, env.sha256, env.bytes, env.turnCount]
        : [ownerId, id, env.title, env.schemaVersion, docJson, env.sha256, env.bytes],
    );
    return rows[0] ? Number(rows[0].revision) : null;
  }

  return {
    /**
     * The app user for a Neon Auth user, created on first use. Idempotent:
     * two concurrent first requests both get the same id.
     */
    async ensureAppUser(authUserId: string): Promise<{ id: string; deleting: boolean }> {
      if (!authUserId) throw new Error("repo.ensureAppUser: empty auth user id");
      const inserted = await db.query(
        `INSERT INTO app_users (auth_user_id) VALUES ($1)
         ON CONFLICT (auth_user_id) DO NOTHING
         RETURNING id, deleted_at`,
        [authUserId],
      );
      const row =
        inserted[0] ??
        (await db.query(`SELECT id, deleted_at FROM app_users WHERE auth_user_id = $1`, [authUserId]))[0];
      if (!row) throw new Error("repo.ensureAppUser: row vanished between insert and select");
      return { id: String(row.id), deleting: row.deleted_at != null };
    },

    /** Live items, newest first; with `trash`, items in Trash for under 30 days. */
    async list(ownerId: string, kind: DocKind, opts: { trash?: boolean } = {}): Promise<DocSummary[]> {
      const t = table(kind);
      const where = opts.trash
        ? `deleted_at IS NOT NULL AND deleted_at > now() - interval '${TRASH_DAYS} days'`
        : `deleted_at IS NULL`;
      const rows = await db.query(
        `SELECT id, title, revision, updated_at, deleted_at
           FROM ${t}
          WHERE owner_id = $1 AND ${where}
          ORDER BY updated_at DESC`,
        [ownerId],
      );
      return rows.map(toSummary);
    },

    async get(ownerId: string, kind: DocKind, id: string): Promise<StoredDoc | null> {
      if (!isUuid(id)) return null;
      const row = await readCurrent(ownerId, kind, id);
      return row ? toDoc(row) : null;
    },

    /**
     * Write a whole document. `expect` is the revision the client last saw
     * (`If-Match`), or "create" (`If-None-Match: *`).
     * - same bytes as stored: `ok` with `noop`, whatever `expect` says;
     * - stale revision, or the item is in Trash: `conflict` with the server copy;
     * - a lower schema_version than stored: `rejected: schema_downgrade`.
     */
    async put(
      ownerId: string,
      kind: DocKind,
      id: string,
      docJson: string,
      expect: number | "create",
    ): Promise<PutResult> {
      const checked = checkEnvelope(kind, id, docJson);
      if (!checked.ok) return { status: "rejected", reason: checked.reason };
      const env = checked.env;
      const t = table(kind);
      const chat = kind === "conversations";

      if (expect === "create") {
        const rev = await insertIfAbsent(ownerId, kind, id, docJson, env);
        if (rev !== null) return { status: "ok", revision: rev, noop: false };
      } else {
        const rows = await db.query(
          `UPDATE ${t}
              SET title = $3, schema_version = $4, doc = $5::jsonb, doc_sha256 = decode($6, 'hex'),
                  doc_bytes = $7::int${chat ? ", turn_count = $9::int" : ""},
                  revision = revision + 1, updated_at = now()
            WHERE owner_id = $1 AND id = $2 AND revision = $8 AND deleted_at IS NULL
              AND schema_version <= $4
              AND doc_sha256 <> decode($6, 'hex')
              AND ${ACCOUNT_BYTES} - doc_bytes + $7::int <= ${MAX_ACCOUNT_BYTES}
            RETURNING revision`,
          chat
            ? [ownerId, id, env.title, env.schemaVersion, docJson, env.sha256, env.bytes, expect, env.turnCount]
            : [ownerId, id, env.title, env.schemaVersion, docJson, env.sha256, env.bytes, expect],
        );
        if (rows[0]) return { status: "ok", revision: Number(rows[0].revision), noop: false };
      }

      // Nothing written: work out why from the current row.
      const cur = await readCurrent(ownerId, kind, id);
      if (!cur) {
        return expect === "create"
          ? { status: "rejected", reason: await capReason(ownerId, kind) }
          : { status: "not_found" };
      }
      if (cur.sha256 === env.sha256 && cur.deleted_at == null) {
        return { status: "ok", revision: Number(cur.revision), noop: true };
      }
      if (expect === "create" || cur.deleted_at != null || Number(cur.revision) !== expect) {
        return { status: "conflict", current: toDoc(cur) };
      }
      if (Number(cur.schema_version) > env.schemaVersion) return { status: "rejected", reason: "schema_downgrade" };
      return { status: "rejected", reason: "account_full" };
    },

    /**
     * First-sign-in import: insert-if-absent per item, up to 20 per call.
     * Running it twice gives the same outcome: the second run reports
     * `already_imported` for everything the first one imported.
     */
    async importDocs(
      ownerId: string,
      kind: DocKind,
      items: { id: string; docJson: string }[],
    ): Promise<ImportOutcome[]> {
      if (items.length > MAX_IMPORT_BATCH) {
        return items.map((it) => ({ id: it.id, result: "rejected", reason: "batch_too_large" }));
      }
      const out: ImportOutcome[] = [];
      for (const it of items) {
        const checked = checkEnvelope(kind, it.id, it.docJson);
        if (!checked.ok) {
          out.push({ id: it.id, result: "rejected", reason: checked.reason });
          continue;
        }
        const rev = await insertIfAbsent(ownerId, kind, it.id, it.docJson, checked.env);
        if (rev !== null) {
          out.push({ id: it.id, result: "imported", revision: rev });
          continue;
        }
        const cur = await readCurrent(ownerId, kind, it.id);
        if (!cur) {
          out.push({ id: it.id, result: "rejected", reason: await capReason(ownerId, kind) });
        } else if (cur.sha256 === checked.env.sha256) {
          out.push({ id: it.id, result: "already_imported", revision: Number(cur.revision) });
        } else {
          out.push({ id: it.id, result: "conflict", revision: Number(cur.revision) });
        }
      }
      return out;
    },

    /** Move to Trash. Already in Trash: `ok` (idempotent). Stale revision: `conflict`. */
    async trash(ownerId: string, kind: DocKind, id: string, expect: number): Promise<TrashResult> {
      if (!isUuid(id)) return { status: "rejected", reason: "bad_id" };
      const t = table(kind);
      const rows = await db.query(
        `UPDATE ${t} SET deleted_at = now(), revision = revision + 1, updated_at = now()
          WHERE owner_id = $1 AND id = $2 AND revision = $3 AND deleted_at IS NULL
          RETURNING revision`,
        [ownerId, id, expect],
      );
      if (rows[0]) return { status: "ok", revision: Number(rows[0].revision) };
      const cur = await readCurrent(ownerId, kind, id);
      if (!cur) return { status: "not_found" };
      if (cur.deleted_at != null) return { status: "ok", revision: Number(cur.revision) };
      return { status: "conflict", current: toDoc(cur) };
    },

    /** Take out of Trash. Not in Trash: `ok` (idempotent). Past 30 days: `not_found`. */
    async restore(ownerId: string, kind: DocKind, id: string): Promise<TrashResult> {
      if (!isUuid(id)) return { status: "rejected", reason: "bad_id" };
      const t = table(kind);
      const rows = await db.query(
        `UPDATE ${t} SET deleted_at = NULL, revision = revision + 1, updated_at = now()
          WHERE owner_id = $1 AND id = $2
            AND deleted_at IS NOT NULL AND deleted_at > now() - interval '${TRASH_DAYS} days'
            AND (SELECT count(*) FROM ${t} WHERE owner_id = $1 AND deleted_at IS NULL) < ${MAX_ITEMS_PER_KIND}
          RETURNING revision`,
        [ownerId, id],
      );
      if (rows[0]) return { status: "ok", revision: Number(rows[0].revision) };
      const cur = await readCurrent(ownerId, kind, id);
      if (!cur) return { status: "not_found" };
      if (cur.deleted_at == null) return { status: "ok", revision: Number(cur.revision) };
      return { status: "rejected", reason: "too_many_items" };
    },

    /** Delete now, from Trash only. Shares go with it (cascade). Returns whether a row went. */
    async deleteForever(ownerId: string, kind: DocKind, id: string): Promise<boolean> {
      if (!isUuid(id)) return false;
      const t = table(kind);
      const rows = await db.query(
        `DELETE FROM ${t} WHERE owner_id = $1 AND id = $2 AND deleted_at IS NOT NULL RETURNING id`,
        [ownerId, id],
      );
      return rows.length > 0;
    },

    /**
     * Store a share. The caller makes the token and the public projection
     * (docs/design §5); only the token's SHA-256 reaches the database.
     */
    async createShare(
      ownerId: string,
      notebookId: string,
      tokenSha256Hex: string,
      snapshotJson: string,
    ): Promise<{ status: "ok" } | { status: "not_found" } | { status: "rejected"; reason: RejectReason }> {
      if (!isUuid(notebookId)) return { status: "rejected", reason: "bad_id" };
      if (!/^[0-9a-f]{64}$/.test(tokenSha256Hex)) throw new Error("repo.createShare: token hash must be 64 hex chars");
      const bytes = Buffer.byteLength(snapshotJson, "utf8");
      if (bytes > MAX_DOC_BYTES) return { status: "rejected", reason: "too_large" };
      const rows = await db.query(
        `INSERT INTO shares (token_sha256, owner_id, notebook_id, snapshot, snapshot_bytes)
         SELECT decode($3, 'hex'), $1::uuid, $2::uuid, $4::jsonb, $5::int
          WHERE EXISTS (SELECT 1 FROM notebooks WHERE owner_id = $1 AND id = $2 AND deleted_at IS NULL)
            AND (SELECT count(*) FROM shares WHERE owner_id = $1 AND revoked_at IS NULL) < ${MAX_ACTIVE_SHARES}
            AND ${ACCOUNT_BYTES} + $5::int <= ${MAX_ACCOUNT_BYTES}
         RETURNING created_at`,
        [ownerId, notebookId, tokenSha256Hex, snapshotJson, bytes],
      );
      if (rows[0]) return { status: "ok" };
      const nb = await db.query(
        `SELECT
           (SELECT count(*) FROM notebooks WHERE owner_id = $1 AND id = $2 AND deleted_at IS NULL) AS nb,
           (SELECT count(*) FROM shares WHERE owner_id = $1 AND revoked_at IS NULL) AS active`,
        [ownerId, notebookId],
      );
      if (Number(nb[0]?.nb ?? 0) === 0) return { status: "not_found" };
      return {
        status: "rejected",
        reason: Number(nb[0]?.active ?? 0) >= MAX_ACTIVE_SHARES ? "too_many_shares" : "account_full",
      };
    },

    /** "Update shared copy": replace the snapshot in place (same token). */
    async updateShareSnapshot(ownerId: string, tokenSha256Hex: string, snapshotJson: string): Promise<boolean> {
      const bytes = Buffer.byteLength(snapshotJson, "utf8");
      if (bytes > MAX_DOC_BYTES) return false;
      const rows = await db.query(
        `UPDATE shares SET snapshot = $3::jsonb, snapshot_bytes = $4::int, snapshot_at = now()
          WHERE owner_id = $1 AND token_sha256 = decode($2, 'hex') AND revoked_at IS NULL
          RETURNING notebook_id`,
        [ownerId, tokenSha256Hex, snapshotJson, bytes],
      );
      return rows.length > 0;
    },

    /** Revoke. Idempotent: revoking twice keeps the first time. */
    async revokeShare(ownerId: string, tokenSha256Hex: string): Promise<boolean> {
      const rows = await db.query(
        `UPDATE shares SET revoked_at = coalesce(revoked_at, now())
          WHERE owner_id = $1 AND token_sha256 = decode($2, 'hex')
          RETURNING notebook_id`,
        [ownerId, tokenSha256Hex],
      );
      return rows.length > 0;
    },

    async listShares(ownerId: string, notebookId: string): Promise<ShareSummary[]> {
      if (!isUuid(notebookId)) return [];
      const rows = await db.query(
        `SELECT encode(token_sha256, 'hex') AS token_sha256, notebook_id, snapshot_at, created_at, revoked_at
           FROM shares WHERE owner_id = $1 AND notebook_id = $2 ORDER BY created_at DESC`,
        [ownerId, notebookId],
      );
      return rows.map((r) => ({
        tokenSha256: String(r.token_sha256),
        notebookId: String(r.notebook_id),
        snapshotAt: iso(r.snapshot_at),
        createdAt: iso(r.created_at),
        revokedAt: r.revoked_at == null ? null : iso(r.revoked_at),
      }));
    },

    /**
     * ALLOWLISTED (no owner): the public share page. Looks up by the token's
     * hash; returns only the stored snapshot, never the live document.
     * Revoked, unknown and trashed all return null (the same 404).
     */
    async getSharedNotebook(tokenSha256Hex: string): Promise<{ snapshot: unknown; snapshotAt: string } | null> {
      if (!/^[0-9a-f]{64}$/.test(tokenSha256Hex)) return null;
      const rows = await db.query(
        `SELECT s.snapshot, s.snapshot_at
           FROM shares s
           JOIN notebooks n ON n.owner_id = s.owner_id AND n.id = s.notebook_id
          WHERE s.token_sha256 = decode($1, 'hex') AND s.revoked_at IS NULL AND n.deleted_at IS NULL`,
        [tokenSha256Hex],
      );
      return rows[0] ? { snapshot: rows[0].snapshot, snapshotAt: iso(rows[0].snapshot_at) } : null;
    },

    /**
     * ALLOWLISTED (no owner): whether a share link opens, without reading
     * its snapshot. The same conditions as getSharedNotebook; proxy.ts
     * uses it so a dead link is an HTTP 404, not a 200 "not found" page.
     */
    async shareIsLive(tokenSha256Hex: string): Promise<boolean> {
      if (!/^[0-9a-f]{64}$/.test(tokenSha256Hex)) return false;
      const rows = await db.query(
        `SELECT 1
           FROM shares s
           JOIN notebooks n ON n.owner_id = s.owner_id AND n.id = s.notebook_id
          WHERE s.token_sha256 = decode($1, 'hex') AND s.revoked_at IS NULL AND n.deleted_at IS NULL`,
        [tokenSha256Hex],
      );
      return rows.length > 0;
    },

    /**
     * Account deletion, step 1 (docs/design §6): mark the account. From
     * here every request answers 403 `account_deleting` and finishes the
     * deletion (lib/server/account-api.ts). Idempotent: keeps the first time.
     */
    async beginAccountDeletion(ownerId: string): Promise<void> {
      await db.query(`UPDATE app_users SET deleted_at = coalesce(deleted_at, now()) WHERE id = $1`, [ownerId]);
    },

    /**
     * Account deletion, step 2: every notebook, chat and share, trashed
     * ones included (account deletion skips the Trash). The marked
     * app_users row stays as a tombstone, so a session the auth server
     * still honours can't start a fresh account under the same id before
     * step 3; the purge removes it a day later. Idempotent.
     */
    async deleteAccountData(ownerId: string): Promise<{ notebooks: number; conversations: number; shares: number }> {
      const sh = await db.query(`DELETE FROM shares WHERE owner_id = $1 RETURNING notebook_id`, [ownerId]);
      const nb = await db.query(`DELETE FROM notebooks WHERE owner_id = $1 RETURNING id`, [ownerId]);
      const cv = await db.query(`DELETE FROM conversations WHERE owner_id = $1 RETURNING id`, [ownerId]);
      return { notebooks: nb.length, conversations: cv.length, shares: sh.length };
    },

    /**
     * ALLOWLISTED (no owner): the daily trash purge. Deletes only by age, so
     * a second run the same day deletes nothing.
     */
    async purgeTrash(): Promise<{ notebooks: number; conversations: number; accounts: number }> {
      const nb = await db.query(
        `DELETE FROM notebooks WHERE deleted_at < now() - interval '${TRASH_DAYS} days' RETURNING id`,
      );
      const cv = await db.query(
        `DELETE FROM conversations WHERE deleted_at < now() - interval '${TRASH_DAYS} days' RETURNING id`,
      );
      // Tombstones of deleted accounts (deleteAccountData), after a day:
      // long past the 5-minute session cookie cache.
      const ac = await db.query(`DELETE FROM app_users WHERE deleted_at < now() - interval '1 day' RETURNING id`);
      return { notebooks: nb.length, conversations: cv.length, accounts: ac.length };
    },
  };
}

export type Repo = ReturnType<typeof createRepo>;
