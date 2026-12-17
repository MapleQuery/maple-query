// Notebook sync (lib/notebook-sync.ts) between "devices": each has its
// own local notebooks and sync records, all share one fake account
// server that follows the API's rules (same bytes = no-op, stale
// revision = 409 with the server copy, Trash, import insert-if-absent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_MS, MAX_ATTEMPTS, NotebookSync, PUSH_DEBOUNCE_MS } from "../lib/notebook-sync";
import type { IndexEntry, StoredNotebook } from "../lib/storage";
import { isEvictable, readSync, type KV } from "../lib/sync-state";

const ACCT = "acct-1";

class MemKV implements KV {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
}

interface Row {
  revision: number;
  doc: string;
  deletedAt: string | null;
}

class Server {
  rows = new Map<string, Row>();
  calls: string[] = [];
  /** Next n requests fail as a network error (after applying, when `afterApply`). */
  failNext = 0;
  afterApply = false;
  status503 = 0;
  /** Runs once when the next request arrives (an edit landing mid-push). */
  onRequest: (() => void) | null = null;

  copy(id: string) {
    const r = this.rows.get(id)!;
    const doc = JSON.parse(r.doc);
    return { id, title: doc.title, revision: r.revision, updatedAt: "t", deletedAt: r.deletedAt, doc };
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input), "http://x");
    const method = init.method ?? "GET";
    const h = new Headers(init.headers);
    this.calls.push(`${method} ${url.pathname}${url.search}`);
    const hook = this.onRequest;
    this.onRequest = null;
    hook?.();
    const fail = this.failNext > 0 && !this.afterApply;
    if (fail) {
      this.failNext -= 1;
      throw new TypeError("fetch failed");
    }
    if (this.status503 > 0) {
      this.status503 -= 1;
      return Response.json({ reason: "db_unavailable" }, { status: 503 });
    }
    const res = this.handle(method, url, h, init.body as string | undefined);
    if (this.failNext > 0 && this.afterApply) {
      this.failNext -= 1;
      throw new TypeError("fetch failed");
    }
    return res;
  };

  handle(method: string, url: URL, h: Headers, body?: string): Response {
    const parts = url.pathname.split("/").filter(Boolean); // api notebooks id [restore]
    if (parts[2] === "import") {
      const { items } = JSON.parse(body!) as { items: { id: string; doc: string }[] };
      const results = items.map(({ id, doc }) => {
        const cur = this.rows.get(id);
        if (!cur) {
          if (doc.length > 5000) return { id, result: "rejected", reason: "too_large" };
          this.rows.set(id, { revision: 1, doc, deletedAt: null });
          return { id, result: "imported", revision: 1 };
        }
        return { id, result: cur.doc === doc ? "already_imported" : "conflict", revision: cur.revision };
      });
      return Response.json({ results });
    }
    if (parts.length === 2) {
      const trash = url.searchParams.get("trash") === "1";
      const items = [...this.rows.entries()]
        .filter(([, r]) => (trash ? r.deletedAt : !r.deletedAt))
        .map(([id]) => {
          const c: Partial<ReturnType<Server["copy"]>> = this.copy(id);
          delete c.doc;
          return c;
        });
      return Response.json({ items });
    }
    const id = parts[2];
    const cur = this.rows.get(id);
    if (parts[3] === "restore") {
      if (!cur) return Response.json({ reason: "not_found" }, { status: 404 });
      if (cur.deletedAt) cur.revision += 1;
      cur.deletedAt = null;
      return Response.json({ revision: cur.revision });
    }
    if (method === "GET") {
      if (!cur) return Response.json({ reason: "not_found" }, { status: 404 });
      return Response.json(this.copy(id));
    }
    if (method === "PUT") {
      if (body!.length > 5000) return Response.json({ reason: "too_large" }, { status: 422 });
      const create = h.get("if-none-match") === "*";
      const expect = create ? null : Number(h.get("if-match")!.replace(/"/g, ""));
      if (!cur) {
        if (!create) return Response.json({ reason: "not_found" }, { status: 404 });
        this.rows.set(id, { revision: 1, doc: body!, deletedAt: null });
        return Response.json({ revision: 1, noop: false });
      }
      if (cur.doc === body && !cur.deletedAt) return Response.json({ revision: cur.revision, noop: true });
      if (create || cur.deletedAt || cur.revision !== expect) {
        return Response.json({ reason: "conflict", current: this.copy(id) }, { status: 409 });
      }
      cur.revision += 1;
      cur.doc = body!;
      return Response.json({ revision: cur.revision, noop: false });
    }
    if (method === "DELETE") {
      if (url.searchParams.get("forever") === "1") {
        const ok = !!cur?.deletedAt && this.rows.delete(id);
        return Response.json({ deleted: ok });
      }
      if (!cur) return Response.json({ reason: "not_found" }, { status: 404 });
      if (cur.deletedAt) return Response.json({ revision: cur.revision });
      if (cur.revision !== Number(h.get("if-match")!.replace(/"/g, ""))) {
        return Response.json({ reason: "conflict", current: this.copy(id) }, { status: 409 });
      }
      cur.revision += 1;
      cur.deletedAt = "now";
      return Response.json({ revision: cur.revision });
    }
    return new Response(null, { status: 405 });
  }
}

class Timers {
  t = 0;
  q: { at: number; fn: () => void; id: number }[] = [];
  n = 0;
  set = (fn: () => void, ms: number) => {
    const id = ++this.n;
    this.q.push({ at: this.t + ms, fn, id });
    return id;
  };
  clear = (h: unknown) => {
    this.q = this.q.filter((x) => x.id !== h);
  };
  /** Advance time, running what falls due (and what those schedule). */
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await settle();
      this.q.sort((a, b) => a.at - b.at);
      const next = this.q[0];
      if (!next || next.at > end) break;
      this.q.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
    await settle();
  }
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

let ids = 0;
function nb(id: string, title: string, extra = ""): StoredNotebook {
  return { schemaVersion: 2, id, title, createdAt: "c", updatedAt: `u${extra}`, blocks: extra ? [{ id: "p", type: "prose", markdown: extra }] : [] };
}

class Device {
  kv = new MemKV();
  docs = new Map<string, StoredNotebook>();
  order: string[] = [];
  signedIn: string | null = ACCT;
  timers = new Timers();
  sync: NotebookSync;
  server: Server;
  constructor(server: Server) {
    this.server = server;
    this.sync = new NotebookSync({
      fetch: server.fetch,
      account: async () => this.signedIn,
      kv: this.kv,
      setTimeout: this.timers.set,
      clearTimeout: this.timers.clear,
      now: () => this.timers.t,
      newId: () => `copy-${++ids}`,
      local: {
        load: (id) => (this.docs.has(id) ? structuredClone(this.docs.get(id)!) : null),
        saveFromAccount: (n) => this.put(n),
        save: (n) => {
          const isNew = !this.docs.has(n.id);
          this.put(n);
          void this.sync.changed(n.id, isNew);
          return true;
        },
        remove: (id) => {
          this.docs.delete(id);
          this.order = this.order.filter((x) => x !== id);
          this.kv.removeItem(`mq:sync:v1:notebooks:${id}`);
        },
        list: (): IndexEntry[] => this.order.map((id) => ({ id, title: this.docs.get(id)!.title, updatedAt: "u" })),
      },
    });
  }
  put(n: StoredNotebook) {
    this.docs.set(n.id, structuredClone(n));
    this.order = [n.id, ...this.order.filter((x) => x !== n.id)];
    return true;
  }
  /** A local edit, as the notebook page makes it. */
  edit(n: StoredNotebook) {
    const isNew = !this.docs.has(n.id);
    this.put(n);
    return this.sync.changed(n.id, isNew);
  }
  rec(id: string) {
    return readSync("notebooks", id, this.kv);
  }
}

test("a notebook made while signed in is pushed 2 s after the last edit, once", async () => {
  const s = new Server();
  const a = new Device(s);
  await a.edit(nb("n1", "One"));
  await a.edit(nb("n1", "One", "typing"));
  await a.timers.advance(PUSH_DEBOUNCE_MS - 1);
  assert.equal(s.calls.length, 0);
  await a.timers.advance(1);
  assert.deepEqual(s.calls, ["PUT /api/notebooks/n1"]);
  assert.deepEqual(a.rec("n1"), { owner: ACCT, baseRevision: 1, dirty: false });
  assert.equal(a.sync.status("n1").state, "synced");
  assert.equal(isEvictable("notebooks", "n1", a.kv), true);
});

test("signed out: no network at all, and an older local notebook waits for the import offer", async () => {
  const s = new Server();
  const a = new Device(s);
  a.signedIn = null;
  await a.edit(nb("old", "Old"));
  await a.timers.advance(60_000);
  assert.equal(await a.sync.open("old"), "none");
  assert.deepEqual(s.calls, []);
  a.signedIn = ACCT;
  await a.edit(nb("old", "Old", "edit")); // not new on this device
  await a.timers.advance(60_000);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(a.sync.pendingImport().map((e) => e.id), ["old"]);
  assert.equal(isEvictable("notebooks", "old", a.kv), false);
});

test("a lost response is retried and lands as a no-op, not a conflict", async () => {
  const s = new Server();
  const a = new Device(s);
  s.failNext = 1;
  s.afterApply = true;
  await a.edit(nb("n1", "One"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(a.sync.status("n1").state, "retrying");
  assert.equal(s.rows.get("n1")!.revision, 1, "the server did apply it");
  await a.timers.advance(BACKOFF_MS[0]);
  assert.equal(a.sync.status("n1").state, "synced");
  assert.deepEqual(a.rec("n1"), { owner: ACCT, baseRevision: 1, dirty: false });
});

test("outage: backs off 2, 5, 15, 30, 60 s and pauses after 10 attempts; the copy stays dirty", async () => {
  const s = new Server();
  const a = new Device(s);
  s.status503 = 100;
  await a.edit(nb("n1", "One"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  const seen: number[] = [];
  for (let i = 0; i < 20; i++) {
    const st = a.sync.status("n1");
    if (st.state !== "retrying") break;
    seen.push(st.retryInMs);
    await a.timers.advance(st.retryInMs);
  }
  assert.deepEqual(seen.slice(0, 5), BACKOFF_MS);
  assert.equal(s.calls.length, MAX_ATTEMPTS);
  assert.equal(a.sync.status("n1").state, "paused");
  assert.equal(a.rec("n1")!.dirty, true);
  // The next edit tries again.
  s.status503 = 0;
  await a.edit(nb("n1", "One", "more"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(a.sync.status("n1").state, "synced");
});

test("an edit made during a push is pushed after it", async () => {
  const s = new Server();
  const a = new Device(s);
  await a.edit(nb("n1", "One"));
  s.onRequest = () => a.put(nb("n1", "One", "during")); // saved while the PUT is out
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(JSON.parse(s.rows.get("n1")!.doc).blocks.length, 0, "the first push carried the old copy");
  assert.equal(a.rec("n1")!.dirty, true);
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(JSON.parse(s.rows.get("n1")!.doc).blocks[0].markdown, "during");
  assert.equal(a.rec("n1")!.dirty, false);
});

async function twoDevices() {
  const s = new Server();
  const a = new Device(s);
  const b = new Device(s);
  await a.edit(nb("n1", "One"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(await b.sync.open("n1"), "fetched");
  assert.deepEqual(b.rec("n1"), { owner: ACCT, baseRevision: 1, dirty: false });
  return { s, a, b };
}

test("open: the account's newer copy replaces an unedited local one silently", async () => {
  const { a, b } = await twoDevices();
  await a.edit(nb("n1", "One", "from A"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.equal(await b.sync.open("n1"), "replaced");
  assert.equal(b.docs.get("n1")!.blocks.length, 1);
  assert.deepEqual(b.rec("n1"), { owner: ACCT, baseRevision: 2, dirty: false });
});

test("open: an edit made while the account's copy was being fetched is not overwritten", async () => {
  const { s, a, b } = await twoDevices();
  await a.edit(nb("n1", "One", "from A"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  s.onRequest = () => void b.edit(nb("n1", "One", "typed on B meanwhile"));
  assert.equal(await b.sync.open("n1"), "conflict");
  assert.equal((b.docs.get("n1")!.blocks[0] as { markdown: string }).markdown, "typed on B meanwhile");
});

test("both changed: nothing is overwritten, pushes pause, and each choice resolves it", async () => {
  for (const choice of ["mine", "theirs", "both"] as const) {
    const { s, a, b } = await twoDevices();
    await a.edit(nb("n1", "One", "from A"));
    await a.timers.advance(PUSH_DEBOUNCE_MS);
    await b.edit(nb("n1", "One", "from B"));
    await b.timers.advance(PUSH_DEBOUNCE_MS);
    assert.equal(b.sync.status("n1").state, "conflict", choice);
    assert.equal(JSON.parse(s.rows.get("n1")!.doc).blocks[0].markdown, "from A");
    assert.equal(b.docs.get("n1")!.blocks[0].type === "prose" && (b.docs.get("n1")!.blocks[0] as { markdown: string }).markdown, "from B");
    // Edits keep landing locally; no push while undecided.
    const before = s.calls.length;
    await b.edit(nb("n1", "One", "from B again"));
    await b.timers.advance(60_000);
    assert.equal(s.calls.length, before);

    if (choice === "mine") {
      await b.sync.keepMine("n1");
      assert.equal(JSON.parse(s.rows.get("n1")!.doc).blocks[0].markdown, "from B again");
      assert.equal(b.rec("n1")!.dirty, false);
    } else if (choice === "theirs") {
      const theirs = await b.sync.useTheirs("n1");
      assert.equal((theirs!.blocks[0] as { markdown: string }).markdown, "from A");
      assert.equal((b.docs.get("n1")!.blocks[0] as { markdown: string }).markdown, "from A");
      assert.deepEqual(b.rec("n1"), { owner: ACCT, baseRevision: 2, dirty: false });
    } else {
      const copyId = await b.sync.keepBoth("n1");
      assert.ok(copyId);
      assert.equal(b.docs.get(copyId)!.title, "One (copy from this device)");
      await b.timers.advance(PUSH_DEBOUNCE_MS);
      assert.equal((JSON.parse(s.rows.get(copyId)!.doc).blocks[0] as { markdown: string }).markdown, "from B again");
      assert.equal((b.docs.get("n1")!.blocks[0] as { markdown: string }).markdown, "from A");
    }
    assert.equal(b.sync.status("n1").state, "synced");
  }
});

test("deleted on another device: an unedited copy goes, an edited one restores it", async () => {
  const { s, a, b } = await twoDevices();
  assert.equal(await a.sync.trash("n1"), "trashed");
  assert.equal(a.docs.has("n1"), false);
  assert.ok(s.rows.get("n1")!.deletedAt);

  // B edited it offline before hearing of the delete: the edit wins.
  await b.edit(nb("n1", "One", "offline edit"));
  await b.timers.advance(PUSH_DEBOUNCE_MS);
  await b.timers.advance(0);
  assert.equal(s.rows.get("n1")!.deletedAt, null);
  assert.equal((JSON.parse(s.rows.get("n1")!.doc).blocks[0] as { markdown: string }).markdown, "offline edit");

  // A third device with an unedited copy drops it on open (it's in Trash, not lost).
  const c = new Device(s);
  assert.equal(await c.sync.open("n1"), "fetched");
  await b.sync.trash("n1");
  assert.equal(await c.sync.open("n1"), "trashed");
  assert.equal(c.docs.has("n1"), false);
  assert.equal(await c.sync.restore("n1"), true);
  assert.equal(c.docs.has("n1"), true);
});

test("reconcile: the account's list adds what's missing and drops what was trashed elsewhere", async () => {
  const { s, a, b } = await twoDevices();
  await a.edit(nb("n2", "Two"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  await a.sync.trash("n1");
  const missing = await b.sync.reconcile();
  assert.deepEqual(missing.map((m) => m.id), ["n2"]);
  assert.equal(b.docs.has("n1"), false);
  assert.ok(s.rows.has("n1"));
});

test("a refused notebook stays on the device, marked, and is never evicted", async () => {
  const s = new Server();
  const a = new Device(s);
  await a.edit(nb("big", "Big", "x".repeat(6000)));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.deepEqual(a.sync.status("big"), { state: "rejected", reason: "too_large" });
  assert.equal(a.rec("big")!.rejected, "too_large");
  assert.ok(a.docs.has("big"));
  assert.equal(isEvictable("notebooks", "big", a.kv), false);
  await a.timers.advance(600_000);
  assert.equal(s.calls.length, 1, "not retried until the next edit");
});

test("import twice (or from two tabs) gives the same outcome", async () => {
  const s = new Server();
  const a = new Device(s);
  a.signedIn = null;
  for (let i = 0; i < 23; i++) await a.edit(nb(`l${i}`, `Local ${i}`));
  await a.edit(nb("huge", "Huge", "x".repeat(6000)));
  a.signedIn = ACCT;
  // Another browser already put a different notebook under one id.
  s.rows.set("l0", { revision: 4, doc: JSON.stringify(nb("l0", "Elsewhere")), deletedAt: null });

  const ids = a.sync.pendingImport().map((e) => e.id);
  assert.equal(ids.length, 24);
  const first = await a.sync.importLocal(ids);
  assert.deepEqual(first, { added: 22, conflicts: 1, refused: 1 });
  assert.equal(s.calls.filter((c) => c.endsWith("/import")).length, 2, "20 per request");
  const recs = ids.map((id) => a.rec(id));
  const rows = JSON.stringify([...s.rows.entries()]);

  const tab2 = new Device(s);
  tab2.signedIn = ACCT;
  for (const id of ids) tab2.put(a.docs.get(id)!);
  const second = await tab2.sync.importLocal(ids);
  assert.deepEqual(second, first);
  assert.deepEqual(ids.map((id) => tab2.rec(id)), recs);
  assert.equal(JSON.stringify([...s.rows.entries()]), rows);
  assert.deepEqual(a.sync.pendingImport(), []);
});

test("sign-out removes this account's synced notebooks and keeps unsynced ones as local", async () => {
  const s = new Server();
  const a = new Device(s);
  a.signedIn = null;
  await a.edit(nb("anon", "Anon"));
  a.signedIn = ACCT;
  await a.edit(nb("synced", "Synced"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  s.status503 = 100;
  await a.edit(nb("dirty", "Dirty"));
  await a.timers.advance(PUSH_DEBOUNCE_MS);
  assert.deepEqual(a.sync.unsynced(ACCT), ["dirty"]);
  const r = a.sync.signedOut(ACCT);
  assert.deepEqual(r, { removed: 1, kept: 1 });
  assert.deepEqual([...a.docs.keys()].sort(), ["anon", "dirty"]);
  assert.equal(a.rec("dirty"), null, "now a local notebook, offered for import next time");
});
