/**
 * Sync between this browser's localStorage and the account, one engine
 * per kind (docs/design/accounts-postgres.md §4). `NotebookSync`
 * (`lib/notebook-sync.ts`) and `ConversationSync`
 * (`lib/conversation-sync.ts`) configure it.
 *
 * localStorage stays the working copy; the account (`/api/<kind>`) is
 * the durable copy and the way between devices. Per item:
 *
 * - **Local edit** (`<store>.save` → `changed`): mark dirty in the sync
 *   record (`lib/sync-state.ts`), push after `debounceMs`. Pushes also
 *   flush when the page is hidden, and on the next page load (a dirty
 *   record survives an interrupted push).
 * - **Push**: `PUT` with `If-Match: "<baseRevision>"`, or
 *   `If-None-Match: *` the first time. One in flight per item.
 *   - 200: clean, new base (still dirty if edited meanwhile).
 *   - 409 and the server copy is in Trash: an unsynced edit outranks a
 *     delete: restore, then push again.
 *   - 409 otherwise: the kind's policy. Notebooks: **conflict**, nothing
 *     is overwritten, pushes pause, and the page asks Keep mine / Use
 *     theirs / Keep both. Chats: `resolve` merges (fast-forward, or fork
 *     a "continued on this device" copy) with nothing lost.
 *   - 422: a permanent refusal (`too_large`, …), kept and shown; tried
 *     again after the next edit.
 *   - Network, 5xx: retried after 2, 5, 15, 30, 60, 60… s, at most 10
 *     times per page session, then paused until reload or the next edit.
 * - **Open** (`open`): fetch the account's copy. Newer and no local
 *   edits: replace the local copy silently. Newer and local edits:
 *   the policy above. In Trash: drop the local copy (unless edited).
 *
 * Signed out, or accounts off: nothing here touches the network.
 * Only items made while signed in, or added through the import offer,
 * are synced: an older item on this device stays local until the person
 * adds it (`pendingImport`, `importLocal`).
 */
import type { IndexEntry } from "./storage";
import { clearSync, listSync, readSync, writeSync, type KV, type SyncKind, type SyncRecord } from "./sync-state";

export const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
export const MAX_ATTEMPTS = 10;
const IMPORT_BATCH = 20;

/** The account's copy, as `GET /api/<kind>/:id` and a 409 return it. */
export interface ServerCopy {
  id: string;
  title: string;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  doc: unknown;
}

export interface ServerSummary {
  id: string;
  title: string;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
}

export type SyncStatus =
  | { state: "local" }
  | { state: "pending" }
  | { state: "syncing" }
  | { state: "synced"; at: number | null }
  | { state: "retrying"; retryInMs: number }
  | { state: "paused" }
  | { state: "rejected"; reason: string }
  | { state: "conflict"; server: ServerCopy };

export type OpenOutcome = "none" | "replaced" | "fetched" | "conflict" | "trashed" | "missing";

export interface SyncedDoc {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface LocalStore<T extends SyncedDoc> {
  load(id: string): T | null;
  /** Save a copy that came from the account (not a local edit). */
  saveFromAccount(n: T): boolean;
  /** Save a local edit (marks it for sync through the save listener). */
  save(n: T): boolean;
  remove(id: string): void;
  list(): IndexEntry[];
}

/** What a kind does differently. */
export interface DocPolicy<T extends SyncedDoc> {
  kind: SyncKind;
  debounceMs: number;
  /** Any stored or fetched document, in the current shape. */
  migrate(raw: unknown): T;
  /** Title of the copy "Keep both" saves (notebooks). */
  copyTitle(title: string): string;
  /**
   * Both changed. Absent: ask the person (conflict). Present: `keep` is
   * what the item becomes, `fork` (optional) a new item made from the
   * local copy so nothing is lost.
   */
  resolve?(local: T, server: T, fresh: { id: string; now: string }): { keep: T; fork?: T };
}

export interface SyncDeps<T extends SyncedDoc> {
  fetch: typeof fetch;
  account: () => Promise<string | null>;
  local: LocalStore<T>;
  kv?: KV | null;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  now?: () => number;
  newId?: () => string;
  /** Tells pages the list changed (fetched, removed, forked). */
  onListChanged?: () => void;
  /** A policy fork was made (chats: "continued on this device"). */
  onForked?: (id: string, forkId: string) => void;
}

function rev(n: number): string {
  return `"${n}"`;
}

export class DocSync<T extends SyncedDoc> {
  private statuses = new Map<string, SyncStatus>();
  private listeners = new Map<string, Set<(s: SyncStatus) => void>>();
  private timers = new Map<string, unknown>();
  private inflight = new Set<string>();
  private again = new Set<string>();
  private attempts = new Map<string, number>();
  private conflicts = new Map<string, ServerCopy>();
  private readonly d: Required<Omit<SyncDeps<T>, "kv">> & { kv: KV | null | undefined };
  readonly kind: SyncKind;
  private readonly policy: DocPolicy<T>;

  constructor(policy: DocPolicy<T>, deps: SyncDeps<T>) {
    this.policy = policy;
    this.kind = policy.kind;
    this.d = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      newId: () => crypto.randomUUID(),
      onListChanged: () => {},
      onForked: () => {},
      ...deps,
      kv: deps.kv,
    };
  }

  // ---- records ---------------------------------------------------------

  private rec(id: string): SyncRecord | null {
    return this.d.kv === undefined ? readSync(this.kind, id) : readSync(this.kind, id, this.d.kv);
  }
  private setRec(id: string, r: SyncRecord): void {
    if (this.d.kv === undefined) writeSync(this.kind, id, r);
    else writeSync(this.kind, id, r, this.d.kv);
  }
  private dropRec(id: string): void {
    if (this.d.kv === undefined) clearSync(this.kind, id);
    else clearSync(this.kind, id, this.d.kv);
  }
  private records(): { id: string; rec: SyncRecord }[] {
    return this.d.kv === undefined ? listSync(this.kind) : listSync(this.kind, this.d.kv);
  }

  // ---- status ----------------------------------------------------------

  status(id: string): SyncStatus {
    const s = this.statuses.get(id);
    if (s) return s;
    const r = this.rec(id);
    if (!r) return { state: "local" };
    if (r.rejected) return { state: "rejected", reason: r.rejected };
    if (r.dirty) return { state: "pending" };
    return { state: "synced", at: null };
  }

  subscribe(id: string, fn: (s: SyncStatus) => void): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  private set(id: string, s: SyncStatus): void {
    this.statuses.set(id, s);
    for (const fn of this.listeners.get(id) ?? []) fn(s);
  }

  // ---- local edits -----------------------------------------------------

  /** A local edit was saved. `isNew`: the item did not exist on this device before. */
  async changed(id: string, isNew: boolean): Promise<void> {
    const acct = await this.d.account();
    if (!acct) return;
    const r = this.rec(id);
    if (!r) {
      // An older local item stays local until the person adds it.
      if (!isNew) return;
      this.setRec(id, { owner: acct, baseRevision: null, dirty: true });
    } else {
      if (r.owner !== acct) return;
      this.setRec(id, { owner: acct, baseRevision: r.baseRevision, dirty: true });
    }
    this.attempts.delete(id);
    if (this.conflicts.has(id)) return; // pushes pause until the person chooses
    this.set(id, { state: "pending" });
    this.schedule(id, this.policy.debounceMs);
  }

  private schedule(id: string, ms: number): void {
    const t = this.timers.get(id);
    if (t !== undefined) this.d.clearTimeout(t);
    this.timers.set(
      id,
      this.d.setTimeout(() => {
        this.timers.delete(id);
        void this.push(id);
      }, ms),
    );
  }

  /** Push every dirty item of this account now (page hidden; page load). */
  async flush(): Promise<void> {
    const acct = await this.d.account();
    if (!acct) return;
    const due = this.records().filter((x) => x.rec.owner === acct && x.rec.dirty && !x.rec.rejected);
    await Promise.all(
      due.map((x) => {
        const t = this.timers.get(x.id);
        if (t !== undefined) {
          this.d.clearTimeout(t);
          this.timers.delete(x.id);
        }
        return this.push(x.id);
      }),
    );
  }

  private retry(id: string): void {
    const n = (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, n);
    if (n >= MAX_ATTEMPTS) {
      this.set(id, { state: "paused" });
      return;
    }
    const ms = BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)];
    this.set(id, { state: "retrying", retryInMs: ms });
    this.schedule(id, ms);
  }

  async push(id: string): Promise<void> {
    if (this.inflight.has(id)) {
      this.again.add(id);
      return;
    }
    if (this.conflicts.has(id)) return;
    const acct = await this.d.account();
    const r = this.rec(id);
    if (!acct || !r || r.owner !== acct) return;
    if (!r.dirty) {
      this.set(id, { state: "synced", at: null });
      return;
    }
    const local = this.d.local.load(id);
    if (!local) return;
    const body = JSON.stringify(local);
    this.inflight.add(id);
    this.set(id, { state: "syncing" });
    try {
      let res: Response;
      try {
        res = await this.d.fetch(`/api/${this.kind}/${id}`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            ...(r.baseRevision === null ? { "if-none-match": "*" } : { "if-match": rev(r.baseRevision) }),
          },
          body,
        });
      } catch {
        this.retry(id);
        return;
      }
      if (res.ok) {
        const { revision } = (await res.json()) as { revision: number };
        const now = this.d.local.load(id);
        const edited = !!now && JSON.stringify(now) !== body;
        this.setRec(id, { owner: acct, baseRevision: revision, dirty: edited });
        this.attempts.delete(id);
        this.set(id, { state: "synced", at: this.d.now() });
        if (edited) this.schedule(id, this.policy.debounceMs);
        return;
      }
      if (res.status === 409) {
        const { current } = (await res.json()) as { current: ServerCopy };
        if (current.deletedAt) {
          // Deleted on another device, edited here: the edit wins.
          const restored = await this.d.fetch(`/api/${this.kind}/${id}/restore`, { method: "POST" }).catch(() => null);
          if (restored?.ok) {
            const { revision } = (await restored.json()) as { revision: number };
            this.setRec(id, { owner: acct, baseRevision: revision, dirty: true });
            this.again.add(id);
            return;
          }
          this.retry(id);
          return;
        }
        if (this.autoResolve(acct, id, current)) return;
        this.conflicts.set(id, current);
        this.set(id, { state: "conflict", server: current });
        return;
      }
      if (res.status === 422) {
        const { reason } = (await res.json().catch(() => ({ reason: "rejected" }))) as { reason: string };
        this.setRec(id, { owner: acct, baseRevision: r.baseRevision, dirty: true, rejected: reason });
        this.set(id, { state: "rejected", reason });
        return;
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        // Signed out meanwhile, account being deleted, or accounts off.
        this.set(id, { state: "local" });
        return;
      }
      this.retry(id);
    } finally {
      this.inflight.delete(id);
      if (this.again.delete(id)) void this.push(id);
    }
  }

  // ---- opening an item ---------------------------------------------

  private async fetchServer(id: string): Promise<ServerCopy | "missing" | null> {
    try {
      const res = await this.d.fetch(`/api/${this.kind}/${id}`, { cache: "no-store" });
      if (res.status === 404) {
        const body = (await res.json().catch(() => ({}))) as { reason?: string };
        return body.reason === "not_found" ? "missing" : null;
      }
      if (!res.ok) return null;
      return (await res.json()) as ServerCopy;
    } catch {
      return null;
    }
  }

  private adopt(acct: string, server: ServerCopy): T {
    const nb = this.policy.migrate(server.doc);
    this.d.local.saveFromAccount(nb);
    this.setRec(server.id, { owner: acct, baseRevision: server.revision, dirty: false });
    this.conflicts.delete(server.id);
    this.set(server.id, { state: "synced", at: this.d.now() });
    return nb;
  }

  /**
   * Bring the local copy in line with the account's when an item is
   * opened. The caller reloads from localStorage on `replaced` and
   * `fetched`.
   */
  async open(id: string): Promise<OpenOutcome> {
    const acct = await this.d.account();
    if (!acct) return this.d.local.load(id) ? "none" : "missing";
    const before = this.rec(id);
    if (before && before.owner !== acct && this.d.local.load(id)) return "none";
    const server = await this.fetchServer(id);
    // Read after the fetch: an edit made while it was out must count.
    const local = this.d.local.load(id);
    const r = this.rec(id);
    const mine = !!r && r.owner === acct;
    if (server === null) return local ? "none" : "missing"; // offline: work locally
    if (server === "missing") {
      if (!local) return "missing";
      if (mine && r.baseRevision !== null) {
        // Deleted forever elsewhere. Edits here recreate it; otherwise it
        // stays on this device, no longer in the account.
        if (r.dirty) {
          this.setRec(id, { ...r, baseRevision: null });
          void this.push(id);
        } else this.dropRec(id);
      } else if (mine && r.dirty) void this.push(id);
      return "none";
    }
    if (server.deletedAt) {
      if (local && mine && r.dirty) {
        void this.push(id); // 409 → restore → push
        return "none";
      }
      if (local && mine) {
        this.d.local.remove(id);
        this.d.onListChanged();
      }
      return local && !mine ? "none" : "trashed";
    }
    if (!local) {
      this.adopt(acct, server);
      this.d.onListChanged();
      return "fetched";
    }
    if (!r) {
      // On this device but never added, and the account has one with the
      // same id (added from another browser): same document → link them.
      if (JSON.stringify(this.policy.migrate(server.doc)) === JSON.stringify(local)) {
        this.setRec(id, { owner: acct, baseRevision: server.revision, dirty: false });
      }
      return "none";
    }
    if (r.baseRevision === server.revision) {
      if (r.dirty) void this.push(id);
      else this.set(id, { state: "synced", at: null });
      return "none";
    }
    if (!r.dirty) {
      this.adopt(acct, server);
      return "replaced";
    }
    if (this.autoResolve(acct, id, server)) return "replaced";
    this.conflicts.set(id, server);
    this.set(id, { state: "conflict", server });
    return "conflict";
  }

  /**
   * Both changed and the kind merges by itself (chats). Saves the merge
   * (and any fork) locally, then pushes what the account lacks. False
   * when the kind asks the person instead.
   */
  private autoResolve(acct: string, id: string, server: ServerCopy): boolean {
    const local = this.d.local.load(id);
    if (!this.policy.resolve || !local) return false;
    const theirs = this.policy.migrate(server.doc);
    const r = this.policy.resolve(local, theirs, { id: this.d.newId(), now: new Date(this.d.now()).toISOString() });
    if (r.fork) this.d.local.save(r.fork); // new on this device: the save listener marks it for sync
    this.d.local.saveFromAccount(r.keep);
    const ahead = JSON.stringify(r.keep) !== JSON.stringify(theirs);
    this.setRec(id, { owner: acct, baseRevision: server.revision, dirty: ahead });
    this.set(id, ahead ? { state: "pending" } : { state: "synced", at: this.d.now() });
    if (ahead) {
      if (this.inflight.has(id)) this.again.add(id);
      else this.schedule(id, 0);
    }
    if (r.fork) this.d.onForked(id, r.fork.id);
    this.d.onListChanged();
    return true;
  }

  // ---- conflicts -------------------------------------------------------

  conflict(id: string): ServerCopy | null {
    return this.conflicts.get(id) ?? null;
  }

  /** Keep this device's copy: write it over the account's. */
  async keepMine(id: string): Promise<void> {
    const server = this.conflicts.get(id);
    const acct = await this.d.account();
    const r = this.rec(id);
    if (!server || !acct || !r) return;
    this.conflicts.delete(id);
    this.setRec(id, { owner: acct, baseRevision: server.revision, dirty: true });
    await this.push(id);
  }

  /** Take the account's copy. Returns it; the caller puts the local one on the undo stack. */
  async useTheirs(id: string): Promise<T | null> {
    const server = this.conflicts.get(id);
    const acct = await this.d.account();
    if (!server || !acct) return null;
    return this.adopt(acct, server);
  }

  /** Save this device's copy as a new item, then take the account's. Returns the copy's id. */
  async keepBoth(id: string): Promise<string | null> {
    const local = this.d.local.load(id);
    if (!local || !this.conflicts.has(id)) return null;
    const now = new Date(this.d.now()).toISOString();
    const copy: T = {
      ...local,
      id: this.d.newId(),
      title: this.policy.copyTitle(local.title),
      createdAt: now,
      updatedAt: now,
    };
    this.d.local.save(copy); // a new item: the save listener marks it for sync
    await this.useTheirs(id);
    this.d.onListChanged();
    return copy.id;
  }

  // ---- list, Trash -----------------------------------------------------

  /** The account's items (or its Trash); null when signed out or unreachable. */
  async listServer(trash = false): Promise<ServerSummary[] | null> {
    const acct = await this.d.account();
    if (!acct) return null;
    try {
      const res = await this.d.fetch(`/api/${this.kind}${trash ? "?trash=1" : ""}`, { cache: "no-store" });
      if (!res.ok) return null;
      return ((await res.json()) as { items: ServerSummary[] }).items;
    } catch {
      return null;
    }
  }

  /**
   * Drop local copies the account no longer has live (trashed or deleted
   * on another device), unless they hold unsynced edits. Returns the
   * account's items this device doesn't have yet.
   */
  async reconcile(): Promise<ServerSummary[]> {
    const acct = await this.d.account();
    const items = await this.listServer();
    if (!acct || !items) return [];
    const live = new Set(items.map((i) => i.id));
    let removed = false;
    for (const e of this.d.local.list()) {
      const r = this.rec(e.id);
      if (r && r.owner === acct && !r.dirty && r.baseRevision !== null && !live.has(e.id)) {
        this.d.local.remove(e.id);
        removed = true;
      }
    }
    if (removed) this.d.onListChanged();
    const local = new Set(this.d.local.list().map((e) => e.id));
    return items.filter((i) => !local.has(i.id));
  }

  /**
   * Delete an item. In the account: to Trash (unsynced edits pushed
   * first). Local only: removed. Returns what happened; on `failed` the
   * local copy is kept.
   */
  async trash(id: string): Promise<"trashed" | "deleted" | "conflict" | "failed"> {
    const acct = await this.d.account();
    let r = this.rec(id);
    if (!acct || !r || r.owner !== acct) {
      this.d.local.remove(id);
      return "deleted";
    }
    if (r.dirty && !this.conflicts.has(id)) {
      await this.push(id);
      r = this.rec(id);
    }
    if (!r || r.baseRevision === null) {
      if (r?.rejected) {
        this.d.local.remove(id); // never made it into the account
        return "deleted";
      }
      return "failed";
    }
    let res: Response;
    try {
      res = await this.d.fetch(`/api/${this.kind}/${id}`, { method: "DELETE", headers: { "if-match": rev(r.baseRevision) } });
    } catch {
      return "failed";
    }
    if (res.ok || res.status === 404) {
      this.d.local.remove(id);
      this.conflicts.delete(id);
      return "trashed";
    }
    if (res.status === 409) {
      const { current } = (await res.json()) as { current: ServerCopy };
      if (current.deletedAt) {
        this.d.local.remove(id);
        return "trashed";
      }
      this.conflicts.set(id, current);
      this.set(id, { state: "conflict", server: current });
      return "conflict";
    }
    return "failed";
  }

  async restore(id: string): Promise<boolean> {
    try {
      const res = await this.d.fetch(`/api/${this.kind}/${id}/restore`, { method: "POST" });
      if (!res.ok) return false;
    } catch {
      return false;
    }
    await this.open(id);
    this.d.onListChanged();
    return true;
  }

  async deleteForever(id: string): Promise<boolean> {
    try {
      const res = await this.d.fetch(`/api/${this.kind}/${id}?forever=1`, { method: "DELETE" });
      return res.ok;
    } catch {
      return false;
    }
  }

  // ---- first sign-in import --------------------------------------------

  /** Items on this device that are in no account. */
  pendingImport(): IndexEntry[] {
    return this.d.local.list().filter((e) => !this.rec(e.id));
  }

  /**
   * Add these local items to the account, 20 per request. Safe to run
   * twice (or in two tabs): the server inserts only what is absent, and a
   * item already added comes back `already_imported`.
   */
  async importLocal(ids: string[]): Promise<{ added: number; conflicts: number; refused: number }> {
    const acct = await this.d.account();
    if (!acct) throw new Error("signed out");
    const out = { added: 0, conflicts: 0, refused: 0 };
    const docs = ids
      .map((id) => ({ id, nb: this.d.local.load(id) }))
      .filter((x): x is { id: string; nb: T } => !!x.nb);
    for (let i = 0; i < docs.length; i += IMPORT_BATCH) {
      const batch = docs.slice(i, i + IMPORT_BATCH);
      const res = await this.d.fetch(`/api/${this.kind}/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: batch.map((x) => ({ id: x.id, doc: JSON.stringify(x.nb) })) }),
      });
      if (!res.ok) throw new Error(`import ${res.status}`);
      const { results } = (await res.json()) as {
        results: ({ id: string; result: "imported" | "already_imported" | "conflict"; revision: number } | { id: string; result: "rejected"; reason: string })[];
      };
      for (const x of results) {
        if (x.result === "imported" || x.result === "already_imported") {
          this.setRec(x.id, { owner: acct, baseRevision: x.revision, dirty: false });
          out.added += 1;
        } else if (x.result === "conflict") {
          // The account has a different item with this id: the next
          // push meets it and asks which to keep.
          this.setRec(x.id, { owner: acct, baseRevision: null, dirty: true });
          out.conflicts += 1;
        } else if (x.result === "rejected") {
          this.setRec(x.id, { owner: acct, baseRevision: null, dirty: true, rejected: x.reason });
          out.refused += 1;
        }
      }
    }
    void this.flush();
    return out;
  }

  // ---- signing out -----------------------------------------------------

  /** Items of this account with changes the account hasn't got. */
  unsynced(acct: string): string[] {
    return this.records()
      .filter((x) => x.rec.owner === acct && x.rec.dirty)
      .map((x) => x.id);
  }

  /**
   * After sign-out: remove this account's synced items from the
   * browser. Ones with unsynced changes stay, as local items.
   */
  signedOut(acct: string): { removed: number; kept: number } {
    let removed = 0;
    let kept = 0;
    for (const { id, rec } of this.records()) {
      if (rec.owner !== acct) continue;
      if (!rec.dirty && rec.baseRevision !== null) {
        this.d.local.remove(id);
        removed += 1;
      } else {
        this.dropRec(id);
        kept += 1;
      }
    }
    for (const t of this.timers.values()) this.d.clearTimeout(t);
    this.timers.clear();
    this.statuses.clear();
    this.conflicts.clear();
    this.attempts.clear();
    this.d.onListChanged();
    return { removed, kept };
  }
}
