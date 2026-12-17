/**
 * The envelope check for a stored notebook or chat: the only part of a
 * document the server reads (docs/design/accounts-postgres.md §3). The
 * inside of `doc` belongs to the client, so the notebook model can change
 * without a database migration.
 *
 * Pure: no driver, no I/O. The SHA-256 and byte count are taken over the
 * exact JSON text the client sent, so a retry of the same bytes is
 * recognised as a no-op.
 */
import { createHash } from "node:crypto";

export type DocKind = "notebooks" | "conversations";
/** The two tables the shared repository functions may touch. */
export const DOC_KINDS: readonly DocKind[] = ["notebooks", "conversations"] as const;

export const MAX_DOC_BYTES = 2 * 1024 * 1024; // 2 MB, also a CHECK constraint
export const MAX_ITEMS_PER_KIND = 200; // live (not trashed) items per account
export const MAX_ACCOUNT_BYTES = 100 * 1024 * 1024; // docs + trash + share snapshots
export const MAX_TITLE_CHARS = 300;
export const MAX_IMPORT_BATCH = 20;
export const MAX_ACTIVE_SHARES = 50;

/** Named reasons a write is refused for good (HTTP 422 later, never retried as-is). */
export type RejectReason =
  | "bad_id"
  | "malformed"
  | "id_mismatch"
  | "bad_schema_version"
  | "title_too_long"
  | "too_large"
  | "too_many_items"
  | "account_full"
  | "schema_downgrade"
  | "too_many_shares"
  | "batch_too_large";

export interface Envelope {
  title: string;
  schemaVersion: number;
  bytes: number;
  sha256: string; // hex
  /** Chats only: the number of user messages in `history`. */
  turnCount: number;
}

export type EnvelopeResult = { ok: true; env: Envelope } | { ok: false; reason: RejectReason };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(id: unknown): id is string {
  return typeof id === "string" && UUID.test(id);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function checkEnvelope(kind: DocKind, id: string, docJson: string): EnvelopeResult {
  if (!isUuid(id)) return { ok: false, reason: "bad_id" };
  const bytes = Buffer.byteLength(docJson, "utf8");
  if (bytes > MAX_DOC_BYTES) return { ok: false, reason: "too_large" };
  let doc: unknown;
  try {
    doc = JSON.parse(docJson);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, reason: "malformed" };
  const d = doc as Record<string, unknown>;
  if (d.id !== id) return { ok: false, reason: "id_mismatch" };
  if (typeof d.title !== "string") return { ok: false, reason: "malformed" };
  if ([...d.title].length > MAX_TITLE_CHARS) return { ok: false, reason: "title_too_long" };
  // Absent means 1: today's documents predate the field.
  const schemaVersion = d.schemaVersion ?? 1;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    return { ok: false, reason: "bad_schema_version" };
  }
  let turnCount = 0;
  if (kind === "notebooks") {
    if (!Array.isArray(d.blocks)) return { ok: false, reason: "malformed" };
  } else {
    if (!Array.isArray(d.history)) return { ok: false, reason: "malformed" };
    turnCount = d.history.filter(
      (m) => m && typeof m === "object" && (m as { role?: unknown }).role === "user",
    ).length;
  }
  return {
    ok: true,
    env: { title: d.title, schemaVersion, bytes, sha256: sha256Hex(docJson), turnCount },
  };
}
