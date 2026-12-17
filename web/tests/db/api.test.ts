// The document API handlers over the real repository and Postgres
// (`pnpm test:db`, TEST_DATABASE_URL = a throwaway Neon branch). Rows
// belong to `test:<run id>:` users and are deleted at the end.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbFromUrl, type Db } from "../../lib/server/db";
import { createRepo, type Repo } from "../../lib/server/repo";
import { docHandlers } from "../../lib/server/doc-api";
import { purgeTrashHandler } from "../../lib/server/cron";

const url = process.env.TEST_DATABASE_URL;
const RUN = `test:${randomUUID()}:`;
const ORIGIN = "http://localhost:3000";

function put(id: string, body: string, headers: Record<string, string>) {
  return new Request(`${ORIGIN}/api/notebooks/${id}`, {
    method: "PUT",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body,
  });
}

describe("document API against Postgres", { skip: url ? false : "TEST_DATABASE_URL is not set" }, () => {
  let db: Db;
  let repo: Repo;
  let owner: string;

  before(async () => {
    db = dbFromUrl(url!);
    repo = createRepo(db);
    owner = (await repo.ensureAppUser(`${RUN}api`)).id;
  });

  after(async () => {
    if (db) await db.query(`DELETE FROM app_users WHERE auth_user_id LIKE $1`, [`${RUN}%`]);
  });

  test("create, lost-response retry, stale write, trash, restore over HTTP", async () => {
    const h = docHandlers("notebooks", { owner: async () => ({ ok: true, ownerId: owner }), repo: () => repo });
    const id = randomUUID();
    const v1 = JSON.stringify({ id, title: "One", blocks: [] });
    const created = await h.put(put(id, v1, { "if-none-match": "*" }), id);
    assert.equal(created.status, 200);
    assert.equal(created.headers.get("etag"), '"1"');

    // The response was "lost": the client retries the same bytes.
    const retry = await h.put(put(id, v1, { "if-none-match": "*" }), id);
    assert.deepEqual(await retry.json(), { revision: 1, noop: true });

    const v2 = JSON.stringify({ id, title: "Two", blocks: [] });
    assert.equal((await h.put(put(id, v2, { "if-match": '"1"' }), id)).status, 200);
    const stale = await h.put(put(id, JSON.stringify({ id, title: "Three", blocks: [] }), { "if-match": '"1"' }), id);
    assert.equal(stale.status, 409);
    const body = (await stale.json()) as { current: { revision: number; doc: { title: string } } };
    assert.equal(body.current.revision, 2);
    assert.equal(body.current.doc.title, "Two");

    const del = new Request(`${ORIGIN}/api/notebooks/${id}`, { method: "DELETE", headers: { origin: ORIGIN, "if-match": '"2"' } });
    assert.equal((await h.remove(del, id)).status, 200);
    const list = await (await h.list(new Request(`${ORIGIN}/api/notebooks?trash=1`))).json();
    assert.ok((list as { items: { id: string }[] }).items.some((i) => i.id === id));
    const restore = new Request(`${ORIGIN}/api/notebooks/${id}/restore`, { method: "POST", headers: { origin: ORIGIN } });
    assert.equal((await h.restore(restore, id)).status, 200);
  });

  test("import twice over HTTP gives the same outcome", async () => {
    const h = docHandlers("notebooks", { owner: async () => ({ ok: true, ownerId: owner }), repo: () => repo });
    const id = randomUUID();
    const body = JSON.stringify({ items: [{ id, doc: JSON.stringify({ id, title: "I", blocks: [] }) }] });
    const mk = () =>
      new Request(`${ORIGIN}/api/notebooks/import`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body,
      });
    const a = (await (await h.importDocs(mk())).json()) as { results: { result: string }[] };
    const b = (await (await h.importDocs(mk())).json()) as { results: { result: string }[] };
    assert.equal(a.results[0].result, "imported");
    assert.equal(b.results[0].result, "already_imported");
  });

  test("the purge cron run twice deletes once", async () => {
    const id = randomUUID();
    await repo.put(owner, "notebooks", id, JSON.stringify({ id, title: "old", blocks: [] }), "create");
    await db.query(`UPDATE notebooks SET deleted_at = now() - interval '40 days' WHERE owner_id = $1 AND id = $2`, [owner, id]);
    const secret = "c".repeat(40);
    const call = () =>
      purgeTrashHandler(new Request(`${ORIGIN}/api/cron/purge-trash`, { headers: { authorization: `Bearer ${secret}` } }), {
        secret,
        repo: () => repo,
      });
    const first = (await (await call()).json()) as { deleted: { notebooks: number } };
    const second = (await (await call()).json()) as { deleted: { notebooks: number } };
    assert.ok(first.deleted.notebooks >= 1);
    assert.equal(second.deleted.notebooks, 0);
  });
});
