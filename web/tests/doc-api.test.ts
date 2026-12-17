// The notebook/chat API handlers (lib/server/doc-api.ts) and the trash
// cron (lib/server/cron.ts), driven with a fake session and repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { docHandlers } from "../lib/server/doc-api";
import { cronAuthorized, purgeTrashHandler } from "../lib/server/cron";
import { json, parseRevision, type Owner } from "../lib/server/http";
import type { Repo } from "../lib/server/repo";

const ORIGIN = "https://maple-query.vercel.app";
const ID = "4b0f6c3e-8f0e-4d0a-9a51-0c2f6a1b7e10";
const OWNER = "11111111-1111-4111-8111-111111111111";

type Call = { fn: string; args: unknown[] };

function fakeRepo(over: Partial<Record<keyof Repo, (...a: unknown[]) => unknown>> = {}) {
  const calls: Call[] = [];
  const base: Record<string, (...a: unknown[]) => unknown> = {
    list: async () => [],
    get: async () => null,
    put: async () => ({ status: "ok", revision: 2, noop: false }),
    trash: async () => ({ status: "ok", revision: 3 }),
    restore: async () => ({ status: "ok", revision: 4 }),
    deleteForever: async () => true,
    importDocs: async (_o: unknown, _k: unknown, items: unknown) =>
      (items as { id: string }[]).map((i) => ({ id: i.id, result: "imported", revision: 1 })),
    purgeTrash: async () => ({ notebooks: 1, conversations: 0, accounts: 0 }),
    ...over,
  };
  const repo = new Proxy(base, {
    get(t, p: string) {
      return (...args: unknown[]) => {
        calls.push({ fn: p, args });
        return t[p](...args);
      };
    },
  }) as unknown as Repo;
  return { repo, calls };
}

function signedIn(): () => Promise<Owner> {
  return async () => ({ ok: true, ownerId: OWNER });
}

function req(method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json", ...opts.headers },
    body: opts.body,
  });
}

const doc = JSON.stringify({ id: ID, title: "t", blocks: [] });

test("owner comes from the session, never from the request", async () => {
  const { repo, calls } = fakeRepo();
  const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
  const body = JSON.stringify({ id: ID, title: "t", blocks: [], owner_id: "someone-else", ownerId: "x" });
  await h.put(req("PUT", `/api/notebooks/${ID}?owner_id=evil`, { headers: { "if-match": '"1"', "x-owner": "evil" }, body }), ID);
  assert.equal(calls[0].fn, "put");
  assert.equal(calls[0].args[0], OWNER);
});

test("signed out and accounts-off answers pass through without touching the database", async () => {
  const { repo, calls } = fakeRepo();
  const out = docHandlers("notebooks", {
    owner: async () => ({ ok: false, response: json(401, { reason: "signed_out" }) }),
    repo: () => repo,
  });
  assert.equal((await out.list(req("GET", "/api/notebooks"))).status, 401);
  assert.equal((await out.put(req("PUT", `/api/notebooks/${ID}`, { headers: { "if-match": '"1"' }, body: doc }), ID)).status, 401);
  assert.equal(calls.length, 0);
});

test("PUT needs If-Match or If-None-Match: *", async () => {
  const { repo, calls } = fakeRepo();
  const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
  const r = await h.put(req("PUT", `/api/notebooks/${ID}`, { body: doc }), ID);
  assert.equal(r.status, 428);
  await h.put(req("PUT", `/api/notebooks/${ID}`, { headers: { "if-none-match": "*" }, body: doc }), ID);
  await h.put(req("PUT", `/api/notebooks/${ID}`, { headers: { "if-match": 'W/"7"' }, body: doc }), ID);
  assert.deepEqual(
    calls.map((c) => c.args[4]),
    ["create", 7],
  );
  assert.equal(calls[0].args[3], doc, "the exact bytes sent reach the repository");
});

test("PUT results map to HTTP: ok + ETag, 409 with the server copy, 404, 422 with a reason", async () => {
  const current = { id: ID, title: "s", revision: 5, updatedAt: "x", deletedAt: null, schemaVersion: 2, doc: { a: 1 } };
  const cases: [unknown, number, (b: Record<string, unknown>, r: Response) => void][] = [
    [{ status: "ok", revision: 2, noop: true }, 200, (b, r) => { assert.equal(b.noop, true); assert.equal(r.headers.get("etag"), '"2"'); }],
    [{ status: "conflict", current }, 409, (b) => assert.deepEqual((b.current as { doc: unknown }).doc, { a: 1 })],
    [{ status: "not_found" }, 404, () => {}],
    [{ status: "rejected", reason: "schema_downgrade" }, 422, (b) => assert.equal(b.reason, "schema_downgrade")],
  ];
  for (const [result, status, check] of cases) {
    const { repo } = fakeRepo({ put: async () => result });
    const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
    const r = await h.put(req("PUT", `/api/notebooks/${ID}`, { headers: { "if-match": '"1"' }, body: doc }), ID);
    assert.equal(r.status, status);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    check((await r.json()) as Record<string, unknown>, r);
  }
});

test("mutations refuse a foreign or missing Origin and a non-JSON body, before any lookup", async () => {
  const { repo, calls } = fakeRepo();
  let asked = 0;
  const h = docHandlers("conversations", {
    owner: async () => {
      asked += 1;
      return { ok: true, ownerId: OWNER };
    },
    repo: () => repo,
  });
  const foreign = { origin: "https://evil.example", "if-match": '"1"' };
  assert.equal((await h.put(req("PUT", `/api/conversations/${ID}`, { headers: foreign, body: doc }), ID)).status, 403);
  assert.equal((await h.remove(req("DELETE", `/api/conversations/${ID}`, { headers: foreign }), ID)).status, 403);
  assert.equal((await h.restore(req("POST", `/api/conversations/${ID}/restore`, { headers: foreign }), ID)).status, 403);
  assert.equal((await h.importDocs(req("POST", `/api/conversations/import`, { headers: foreign, body: "{}" }))).status, 403);
  const noOrigin = new Request(`${ORIGIN}/api/conversations/${ID}`, { method: "DELETE", headers: { "if-match": '"1"' } });
  assert.equal((await h.remove(noOrigin, ID)).status, 403);
  const form = await h.put(
    req("PUT", `/api/conversations/${ID}`, { headers: { "content-type": "text/plain", "if-match": '"1"' }, body: doc }),
    ID,
  );
  assert.equal(form.status, 415);
  assert.equal(calls.length, 0);
  assert.equal(asked, 0);
});

test("DELETE moves to Trash with If-Match, or deletes forever with ?forever=1", async () => {
  const { repo, calls } = fakeRepo();
  const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
  assert.equal((await h.remove(req("DELETE", `/api/notebooks/${ID}`), ID)).status, 428);
  assert.equal((await h.remove(req("DELETE", `/api/notebooks/${ID}`, { headers: { "if-match": '"2"' } }), ID)).status, 200);
  const f = await h.remove(req("DELETE", `/api/notebooks/${ID}?forever=1`), ID);
  assert.deepEqual(await f.json(), { deleted: true });
  assert.deepEqual(calls.map((c) => c.fn), ["trash", "deleteForever"]);
});

test("database outages are 503 with a reason; other errors are 500 without details", async () => {
  for (const [err, status, reason] of [
    [Object.assign(new Error("quota"), { code: "53000" }), 503, "db_suspended"],
    [new TypeError("fetch failed"), 503, "db_unavailable"],
    [new Error("syntax error"), 500, "internal"],
  ] as const) {
    const { repo } = fakeRepo({ list: async () => { throw err; } });
    const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
    const r = await h.list(req("GET", "/api/notebooks"));
    assert.equal(r.status, status);
    assert.deepEqual(await r.json(), { reason });
  }
});

test("list passes ?trash=1 through", async () => {
  const { repo, calls } = fakeRepo();
  const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
  await h.list(req("GET", "/api/notebooks?trash=1"));
  await h.list(req("GET", "/api/notebooks"));
  assert.deepEqual(calls.map((c) => c.args[2]), [{ trash: true }, { trash: false }]);
});

test("import validates the batch and passes exact document text", async () => {
  const { repo, calls } = fakeRepo();
  const h = docHandlers("notebooks", { owner: signedIn(), repo: () => repo });
  const send = (body: string) => h.importDocs(req("POST", "/api/notebooks/import", { body }));
  assert.equal((await send("nope")).status, 422);
  assert.equal((await send(JSON.stringify({ items: [{ id: ID, doc: { not: "a string" } }] }))).status, 422);
  const many = Array.from({ length: 21 }, () => ({ id: ID, doc }));
  assert.deepEqual(await (await send(JSON.stringify({ items: many }))).json(), { reason: "batch_too_large" });
  const ok = await send(JSON.stringify({ items: [{ id: ID, doc }] }));
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.at(-1)?.args[2], [{ id: ID, docJson: doc }]);
});

test("parseRevision", () => {
  assert.equal(parseRevision('"12"'), 12);
  assert.equal(parseRevision('W/"3"'), 3);
  assert.equal(parseRevision("4"), 4);
  assert.equal(parseRevision("*"), null);
  assert.equal(parseRevision(null), null);
  assert.equal(parseRevision('"-1"'), null);
});

test("cron: refuses without the secret, with a wrong one, and when unset; purges with it", async () => {
  assert.equal(cronAuthorized(null, "s".repeat(32)), false);
  assert.equal(cronAuthorized(`Bearer ${"s".repeat(32)}`, undefined), false);
  assert.equal(cronAuthorized("Bearer short", "short"), false, "a weak secret is treated as unset");
  assert.equal(cronAuthorized(`Bearer ${"x".repeat(32)}`, "s".repeat(32)), false);
  assert.equal(cronAuthorized(`Bearer ${"s".repeat(32)}`, "s".repeat(32)), true);

  const { repo, calls } = fakeRepo();
  const secret = "s".repeat(32);
  const denied = await purgeTrashHandler(new Request(`${ORIGIN}/api/cron/purge-trash`), { secret, repo: () => repo });
  assert.equal(denied.status, 401);
  assert.equal(calls.length, 0);
  const ok = await purgeTrashHandler(
    new Request(`${ORIGIN}/api/cron/purge-trash`, { headers: { authorization: `Bearer ${secret}` } }),
    { secret, repo: () => repo },
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { deleted: { notebooks: 1, conversations: 0, accounts: 0 } });
});
