// lib/server/repo.ts against a real Postgres (`pnpm test:db`).
//
// Needs TEST_DATABASE_URL: a Neon branch made for testing, already migrated
// (`DATABASE_URL_UNPOOLED=<same url> pnpm db:migrate`). Runbook:
// docs/INFRA.md#neon-postgres. Every row this file writes belongs to app
// users whose auth_user_id starts with `test:<run id>:`, and they are
// deleted at the end (the cascade takes their notebooks, chats and shares).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbFromUrl, type Db } from "../../lib/server/db";
import { createRepo, type Repo } from "../../lib/server/repo";
import { MAX_DOC_BYTES, sha256Hex } from "../../lib/server/envelope";

const url = process.env.TEST_DATABASE_URL;
const RUN = `test:${randomUUID()}:`;

function notebook(id: string, title = "Housing starts", extra: Record<string, unknown> = {}) {
  return JSON.stringify({ id, title, createdAt: "2026-12-17", updatedAt: "2026-12-17", blocks: [], ...extra });
}

function chat(id: string, users: number) {
  const history = Array.from({ length: users }, (_, i) => [
    { role: "user", content: `q${i}` },
    { role: "assistant", content: `a${i}` },
  ]).flat();
  return JSON.stringify({ id, title: "Chat", createdAt: "", updatedAt: "", history, evidenceByTurnId: {} });
}

describe("repo against Postgres", { skip: url ? false : "TEST_DATABASE_URL is not set" }, () => {
  let db: Db;
  let repo: Repo;
  let alice: string;
  let bob: string;

  before(async () => {
    db = dbFromUrl(url!);
    repo = createRepo(db);
    const tables = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('app_users','notebooks','conversations','shares','schema_migrations')`,
    );
    assert.equal(Number(tables[0].n), 5, "run `pnpm db:migrate` against TEST_DATABASE_URL first");
    alice = (await repo.ensureAppUser(`${RUN}alice`)).id;
    bob = (await repo.ensureAppUser(`${RUN}bob`)).id;
  });

  after(async () => {
    if (!db) return;
    await db.query(`DELETE FROM app_users WHERE auth_user_id LIKE $1`, [`${RUN}%`]);
    const left = await db.query<{ n: string }>(`SELECT count(*) AS n FROM app_users WHERE auth_user_id LIKE $1`, [
      `${RUN}%`,
    ]);
    assert.equal(Number(left[0].n), 0, "test rows cleaned up");
  });

  test("ensureAppUser is idempotent, also when called concurrently", async () => {
    const ids = await Promise.all([1, 2, 3].map(() => repo.ensureAppUser(`${RUN}carol`)));
    assert.equal(new Set(ids.map((r) => r.id)).size, 1);
    assert.equal(ids[0].deleting, false);
  });

  test("create, read back equal, update with If-Match, stale revision conflicts", async () => {
    const id = randomUUID();
    const v1 = notebook(id, "One");
    const created = await repo.put(alice, "notebooks", id, v1, "create");
    assert.deepEqual(created, { status: "ok", revision: 1, noop: false });

    const got = await repo.get(alice, "notebooks", id);
    assert.equal(got?.revision, 1);
    assert.deepEqual(got?.doc, JSON.parse(v1));

    const v2 = notebook(id, "Two");
    assert.deepEqual(await repo.put(alice, "notebooks", id, v2, 1), { status: "ok", revision: 2, noop: false });

    const stale = await repo.put(alice, "notebooks", id, notebook(id, "Three"), 1);
    assert.equal(stale.status, "conflict");
    if (stale.status === "conflict") {
      assert.equal(stale.current.revision, 2);
      assert.equal(stale.current.title, "Two");
    }
    // Nothing was written by the conflict.
    assert.equal((await repo.get(alice, "notebooks", id))?.title, "Two");
  });

  test("same bytes again is a no-op whatever If-Match says (lost-response retry)", async () => {
    const id = randomUUID();
    const doc = notebook(id);
    await repo.put(alice, "notebooks", id, doc, "create");
    assert.deepEqual(await repo.put(alice, "notebooks", id, doc, "create"), { status: "ok", revision: 1, noop: true });
    assert.deepEqual(await repo.put(alice, "notebooks", id, doc, 99), { status: "ok", revision: 1, noop: true });
    const stored = await db.query<{ h: string }>(
      `SELECT encode(doc_sha256,'hex') AS h FROM notebooks WHERE owner_id = $1 AND id = $2`,
      [alice, id],
    );
    assert.equal(stored[0].h, sha256Hex(doc));
  });

  test("owner isolation: another user's id finds nothing, and writing it makes a separate row", async () => {
    const id = randomUUID();
    await repo.put(alice, "notebooks", id, notebook(id, "Alice's"), "create");

    assert.equal(await repo.get(bob, "notebooks", id), null);
    assert.equal((await repo.list(bob, "notebooks")).some((n) => n.id === id), false);
    assert.equal((await repo.put(bob, "notebooks", id, notebook(id, "Bob's"), 1)).status, "not_found");
    assert.equal((await repo.trash(bob, "notebooks", id, 1)).status, "not_found");
    assert.equal(await repo.deleteForever(bob, "notebooks", id), false);

    // Bob creating the same id writes into his own namespace only.
    assert.equal((await repo.put(bob, "notebooks", id, notebook(id, "Bob's"), "create")).status, "ok");
    assert.equal((await repo.get(alice, "notebooks", id))?.title, "Alice's");
    assert.equal((await repo.get(bob, "notebooks", id))?.title, "Bob's");
  });

  test("schema downgrade is refused; a newer version is accepted", async () => {
    const id = randomUUID();
    await repo.put(alice, "notebooks", id, notebook(id, "v2", { schemaVersion: 2 }), "create");
    assert.deepEqual(await repo.put(alice, "notebooks", id, notebook(id, "v1 again"), 1), {
      status: "rejected",
      reason: "schema_downgrade",
    });
    assert.equal((await repo.put(alice, "notebooks", id, notebook(id, "v3", { schemaVersion: 3 }), 1)).status, "ok");
  });

  test("over 2 MB is rejected before the database, and the CHECK constraint backs it up", async () => {
    const id = randomUUID();
    const big = notebook(id, "big", { pad: "x".repeat(MAX_DOC_BYTES) });
    assert.deepEqual(await repo.put(alice, "notebooks", id, big, "create"), { status: "rejected", reason: "too_large" });
    await assert.rejects(
      db.query(
        `INSERT INTO notebooks (owner_id, id, title, schema_version, doc, doc_sha256, doc_bytes)
         VALUES ($1, $2, 't', 1, '{}'::jsonb, '\\x00', $3)`,
        [alice, id, MAX_DOC_BYTES + 1],
      ),
      /check constraint/i,
    );
  });

  test("trash, list, restore, delete forever: each safe to repeat", async () => {
    const id = randomUUID();
    await repo.put(alice, "notebooks", id, notebook(id), "create");
    const t1 = await repo.trash(alice, "notebooks", id, 1);
    assert.deepEqual(t1, { status: "ok", revision: 2 });
    assert.deepEqual(await repo.trash(alice, "notebooks", id, 1), { status: "ok", revision: 2 }, "second trash is a no-op");
    assert.equal((await repo.list(alice, "notebooks")).some((n) => n.id === id), false);
    assert.equal((await repo.list(alice, "notebooks", { trash: true })).some((n) => n.id === id), true);
    // A write to a trashed item is a conflict, not a silent resurrect.
    assert.equal((await repo.put(alice, "notebooks", id, notebook(id, "edit"), 2)).status, "conflict");

    assert.deepEqual(await repo.restore(alice, "notebooks", id), { status: "ok", revision: 3 });
    assert.deepEqual(await repo.restore(alice, "notebooks", id), { status: "ok", revision: 3 }, "second restore is a no-op");
    assert.equal(await repo.deleteForever(alice, "notebooks", id), false, "only from Trash");

    await repo.trash(alice, "notebooks", id, 3);
    assert.equal(await repo.deleteForever(alice, "notebooks", id), true);
    assert.equal(await repo.deleteForever(alice, "notebooks", id), false, "second delete is a no-op");
    assert.equal(await repo.get(alice, "notebooks", id), null);
  });

  test("items trashed over 30 days ago are hidden before the purge, and the purge removes them once", async () => {
    const id = randomUUID();
    await repo.put(alice, "notebooks", id, notebook(id), "create");
    await db.query(
      `UPDATE notebooks SET deleted_at = now() - interval '31 days' WHERE owner_id = $1 AND id = $2`,
      [alice, id],
    );
    assert.equal(await repo.get(alice, "notebooks", id), null);
    assert.equal((await repo.list(alice, "notebooks", { trash: true })).some((n) => n.id === id), false);
    const first = await repo.purgeTrash();
    assert.ok(first.notebooks >= 1);
    const gone = await db.query(`SELECT 1 FROM notebooks WHERE owner_id = $1 AND id = $2`, [alice, id]);
    assert.equal(gone.length, 0);
  });

  test("account deletion: marked, every row gone (trash and shares too), idempotent; the purge drops the tombstone", async () => {
    const dave = (await repo.ensureAppUser(`${RUN}dave`)).id;
    const [n1, n2, c1] = [randomUUID(), randomUUID(), randomUUID()];
    await repo.put(dave, "notebooks", n1, notebook(n1), "create");
    await repo.put(dave, "notebooks", n2, notebook(n2), "create");
    await repo.trash(dave, "notebooks", n2, 1);
    await repo.put(dave, "conversations", c1, chat(c1, 1), "create");
    assert.equal((await repo.createShare(dave, n1, sha256Hex(`${RUN}dave-token`), "{}")).status, "ok");

    await repo.beginAccountDeletion(dave);
    await repo.beginAccountDeletion(dave);
    const again = await repo.ensureAppUser(`${RUN}dave`);
    assert.deepEqual(again, { id: dave, deleting: true }, "a session still in use finds the marked row, not a fresh account");
    assert.deepEqual(await repo.deleteAccountData(dave), { notebooks: 2, conversations: 1, shares: 1 });
    assert.deepEqual(await repo.deleteAccountData(dave), { notebooks: 0, conversations: 0, shares: 0 });
    assert.equal(await repo.getSharedNotebook(sha256Hex(`${RUN}dave-token`)), null);

    await db.query(`UPDATE app_users SET deleted_at = now() - interval '2 days' WHERE id = $1`, [dave]);
    assert.ok((await repo.purgeTrash()).accounts >= 1);
    assert.equal((await db.query(`SELECT 1 FROM app_users WHERE id = $1`, [dave])).length, 0);
    // Alice is untouched.
    assert.equal((await repo.ensureAppUser(`${RUN}alice`)).deleting, false);
  });

  test("import twice gives the same outcome; a changed copy is a conflict", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const items = [
      { id: a, docJson: notebook(a, "A") },
      { id: b, docJson: notebook(b, "B") },
      { id: "nope", docJson: "{}" },
    ];
    const first = await repo.importDocs(alice, "notebooks", items);
    assert.deepEqual(
      first.map((o) => o.result),
      ["imported", "imported", "rejected"],
    );
    const second = await repo.importDocs(alice, "notebooks", items);
    assert.deepEqual(
      second.map((o) => o.result),
      ["already_imported", "already_imported", "rejected"],
    );
    const changed = await repo.importDocs(alice, "notebooks", [{ id: a, docJson: notebook(a, "A, edited elsewhere") }]);
    assert.equal(changed[0].result, "conflict");
    assert.equal((await repo.get(alice, "notebooks", a))?.title, "A", "import never overwrites");
    const tooMany = await repo.importDocs(
      alice,
      "notebooks",
      Array.from({ length: 21 }, () => ({ id: randomUUID(), docJson: "{}" })),
    );
    assert.ok(tooMany.every((o) => o.result === "rejected" && o.reason === "batch_too_large"));
  });

  test("chats: same envelope, turn_count stored", async () => {
    const id = randomUUID();
    assert.equal((await repo.put(alice, "conversations", id, chat(id, 3), "create")).status, "ok");
    const rows = await db.query<{ turn_count: number }>(
      `SELECT turn_count FROM conversations WHERE owner_id = $1 AND id = $2`,
      [alice, id],
    );
    assert.equal(rows[0].turn_count, 3);
    assert.deepEqual(await repo.put(alice, "conversations", id, chat(id, 4), 1), { status: "ok", revision: 2, noop: false });
    const rows2 = await db.query<{ turn_count: number }>(
      `SELECT turn_count FROM conversations WHERE owner_id = $1 AND id = $2`,
      [alice, id],
    );
    assert.equal(rows2[0].turn_count, 4);
  });

  test("shares: snapshot by token hash, owner-scoped revoke, hidden when trashed or revoked", async () => {
    const id = randomUUID();
    await repo.put(alice, "notebooks", id, notebook(id), "create");
    const hash = sha256Hex(`token-${randomUUID()}`);
    assert.deepEqual(await repo.createShare(alice, id, hash, JSON.stringify({ title: "public" })), { status: "ok" });
    assert.deepEqual((await repo.getSharedNotebook(hash))?.snapshot, { title: "public" });

    // Bob can neither share Alice's notebook nor revoke or update her link.
    assert.deepEqual(await repo.createShare(bob, id, sha256Hex("x"), "{}"), { status: "not_found" });
    assert.equal(await repo.revokeShare(bob, hash), false);
    assert.equal(await repo.updateShareSnapshot(bob, hash, JSON.stringify({ title: "defaced" })), false);
    assert.deepEqual(await repo.listShares(bob, id), []);

    // The live doc never reaches the link; the snapshot changes only on update.
    await repo.put(alice, "notebooks", id, notebook(id, "edited"), 1);
    assert.deepEqual((await repo.getSharedNotebook(hash))?.snapshot, { title: "public" });
    assert.equal(await repo.updateShareSnapshot(alice, hash, JSON.stringify({ title: "updated" })), true);
    assert.deepEqual((await repo.getSharedNotebook(hash))?.snapshot, { title: "updated" });

    await repo.trash(alice, "notebooks", id, 2);
    assert.equal(await repo.getSharedNotebook(hash), null, "trashed notebook's link is dead");
    await repo.restore(alice, "notebooks", id);
    assert.notEqual(await repo.getSharedNotebook(hash), null, "and works again on restore");

    assert.equal(await repo.revokeShare(alice, hash), true);
    assert.equal(await repo.revokeShare(alice, hash), true, "revoking twice is fine");
    assert.equal(await repo.getSharedNotebook(hash), null);
    assert.equal((await repo.listShares(alice, id))[0].revokedAt !== null, true);
  });

  test("caps: 200 live items per kind, 100 MB per account (trash counts toward bytes, not items)", async () => {
    const erin = (await repo.ensureAppUser(`${RUN}erin`)).id;
    // 200 small live notebooks, written directly to keep the test fast.
    await db.query(
      `INSERT INTO notebooks (owner_id, id, title, schema_version, doc, doc_sha256, doc_bytes)
       SELECT $1, gen_random_uuid(), 'n', 1, '{}'::jsonb, '\\x00', 2 FROM generate_series(1, 200)`,
      [erin],
    );
    const id = randomUUID();
    assert.deepEqual(await repo.put(erin, "notebooks", id, notebook(id), "create"), {
      status: "rejected",
      reason: "too_many_items",
    });
    // Chats have their own 200.
    assert.equal((await repo.put(erin, "conversations", id, chat(id, 1), "create")).status, "ok");
    // Trash one notebook: the item cap frees up.
    await db.query(
      `UPDATE notebooks SET deleted_at = now() WHERE owner_id = $1 AND id = (SELECT id FROM notebooks WHERE owner_id = $1 LIMIT 1)`,
      [erin],
    );
    assert.equal((await repo.put(erin, "notebooks", id, notebook(id), "create")).status, "ok");

    // Fill the account to 100 MB with trashed chats (they count toward bytes).
    await db.query(
      `INSERT INTO conversations (owner_id, id, title, schema_version, doc, doc_sha256, doc_bytes, turn_count, deleted_at)
       SELECT $1, gen_random_uuid(), 'c', 1, '{}'::jsonb, '\\x00', 2097152, 0, now() FROM generate_series(1, 50)`,
      [erin],
    );
    const c2 = randomUUID();
    assert.deepEqual(await repo.put(erin, "conversations", c2, chat(c2, 1), "create"), {
      status: "rejected",
      reason: "account_full",
    });
    // Growing an existing document past the account total is refused too.
    const grown = notebook(id, "grown", { pad: "x".repeat(1_500_000) });
    assert.deepEqual(await repo.put(erin, "notebooks", id, grown, 1), { status: "rejected", reason: "account_full" });
  });

  test("deleting a user cascades to everything they own", async () => {
    const dave = (await repo.ensureAppUser(`${RUN}dave`)).id;
    const id = randomUUID();
    await repo.put(dave, "notebooks", id, notebook(id), "create");
    await repo.createShare(dave, id, sha256Hex(`t-${id}`), "{}");
    await db.query(`DELETE FROM app_users WHERE id = $1`, [dave]);
    const left = await db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM notebooks WHERE owner_id = $1) + (SELECT count(*) FROM shares WHERE owner_id = $1) AS n`,
      [dave],
    );
    assert.equal(Number(left[0].n), 0);
  });
});
