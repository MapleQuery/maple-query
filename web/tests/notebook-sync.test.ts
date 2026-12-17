// Notebook sync (lib/notebook-sync.ts) between "devices": each has its
// own local notebooks and sync records, all share one fake account
// server that follows the API's rules (same bytes = no-op, stale
// revision = 409 with the server copy, Trash, import insert-if-absent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_MS, MAX_ATTEMPTS, NotebookSync, PUSH_DEBOUNCE_MS } from "../lib/notebook-sync";
import type { StoredNotebook } from "../lib/storage";
import { isEvictable } from "../lib/sync-state";
import { ACCT, Device, Server } from "./sync-fakes";

function nb(id: string, title: string, extra = ""): StoredNotebook {
  return { schemaVersion: 2, id, title, createdAt: "c", updatedAt: `u${extra}`, blocks: extra ? [{ id: "p", type: "prose", markdown: extra }] : [] };
}

const NB = (s: Server) => new Device<StoredNotebook>(s, (d) => new NotebookSync(d));

test("a notebook made while signed in is pushed 2 s after the last edit, once", async () => {
  const s = new Server();
  const a = NB(s);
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
  const a = NB(s);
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
  const a = NB(s);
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
  const a = NB(s);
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
  const a = NB(s);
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
  const a = NB(s);
  const b = NB(s);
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
  const c = NB(s);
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
  const a = NB(s);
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
  const a = NB(s);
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

  const tab2 = NB(s);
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
  const a = NB(s);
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
