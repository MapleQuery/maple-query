/**
 * Per-item sync records, kept in localStorage beside the items
 * themselves (docs/design/accounts-postgres.md §4 "When the client saves").
 *
 * `mq:sync:v1:<kind>:<id>` = {@link SyncRecord}. No record means the item
 * has never been in an account: it lives on this device only.
 *
 * `storage.ts` reads these to decide what it may evict: only an item the
 * account already holds, unchanged since (`isEvictable`). Everything else
 * is kept until the person exports or deletes it.
 */

export type SyncKind = "notebooks" | "conversations";

export interface SyncRecord {
  /** The account (Neon Auth user id) this item was added to. */
  owner: string;
  /** The server revision the local copy was last equal to; null before the first successful push. */
  baseRevision: number | null;
  /** Local edits the account hasn't got yet. */
  dirty: boolean;
  /** A permanent refusal (`too_large`, `account_full`, …): not retried until the next edit. */
  rejected?: string;
}

const PREFIX = "mq:sync:v1:";

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length: number;
  key(i: number): string | null;
}

function store(): KV | null {
  try {
    return typeof window !== "undefined" && "localStorage" in window ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function syncKey(kind: SyncKind, id: string): string {
  return `${PREFIX}${kind}:${id}`;
}

export function readSync(kind: SyncKind, id: string, kv: KV | null = store()): SyncRecord | null {
  if (!kv) return null;
  try {
    const raw = kv.getItem(syncKey(kind, id));
    if (!raw) return null;
    const r = JSON.parse(raw) as SyncRecord;
    return typeof r?.owner === "string" ? r : null;
  } catch {
    return null;
  }
}

export function writeSync(kind: SyncKind, id: string, rec: SyncRecord, kv: KV | null = store()): void {
  // A failed write (quota) leaves the record as it was: the item stays
  // "never synced" or dirty, which only ever causes an extra push.
  try {
    kv?.setItem(syncKey(kind, id), JSON.stringify(rec));
  } catch {
    /* see above */
  }
}

export function clearSync(kind: SyncKind, id: string, kv: KV | null = store()): void {
  kv?.removeItem(syncKey(kind, id));
}

/** Every record of a kind, for sign-out and the import offer. */
export function listSync(kind: SyncKind, kv: KV | null = store()): { id: string; rec: SyncRecord }[] {
  if (!kv) return [];
  const pre = `${PREFIX}${kind}:`;
  const out: { id: string; rec: SyncRecord }[] = [];
  for (let i = 0; i < kv.length; i++) {
    const k = kv.key(i);
    if (!k?.startsWith(pre)) continue;
    const id = k.slice(pre.length);
    const rec = readSync(kind, id, kv);
    if (rec) out.push({ id, rec });
  }
  return out;
}

/** The account holds this exact copy: the local one can go and be fetched again. */
export function isEvictable(kind: SyncKind, id: string, kv: KV | null = store()): boolean {
  const r = readSync(kind, id, kv);
  return !!r && !r.dirty && r.baseRevision !== null && !r.rejected;
}
