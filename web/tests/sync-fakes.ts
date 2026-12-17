// Fakes for the sync engine tests: an in-memory account server that
// follows the API's rules, a manual clock, and "devices" (own local
// store and sync records, shared server).
import type { DocSync, SyncDeps, SyncedDoc } from "../lib/doc-sync";
import type { IndexEntry } from "../lib/storage";
import { readSync, type KV } from "../lib/sync-state";

export const ACCT = "acct-1";

export class MemKV implements KV {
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

export class Server {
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

export class Timers {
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

export async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

export class Device<T extends SyncedDoc> {
  static ids = 0;
  kv = new MemKV();
  docs = new Map<string, T>();
  order: string[] = [];
  signedIn: string | null = ACCT;
  timers = new Timers();
  sync: DocSync<T>;
  server: Server;
  constructor(server: Server, make: (deps: SyncDeps<T>) => DocSync<T>) {
    this.server = server;
    this.sync = make({
      fetch: server.fetch,
      account: async () => this.signedIn,
      kv: this.kv,
      setTimeout: this.timers.set,
      clearTimeout: this.timers.clear,
      now: () => this.timers.t,
      newId: () => `copy-${++Device.ids}`,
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
          this.kv.removeItem(`mq:sync:v1:${this.sync.kind}:${id}`);
        },
        list: (): IndexEntry[] => this.order.map((id) => ({ id, title: this.docs.get(id)!.title, updatedAt: "u" })),
      },
    });
  }
  put(n: T) {
    this.docs.set(n.id, structuredClone(n));
    this.order = [n.id, ...this.order.filter((x) => x !== n.id)];
    return true;
  }
  /** A local edit, as the notebook page makes it. */
  edit(n: T) {
    const isNew = !this.docs.has(n.id);
    this.put(n);
    return this.sync.changed(n.id, isNew);
  }
  rec(id: string) {
    return readSync(this.sync.kind, id, this.kv);
  }
}

