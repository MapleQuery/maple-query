// localStorage limits never delete anything silently (lib/storage.ts):
// only a notebook the account already holds, unchanged, may be evicted.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

class QuotaStorage {
  m = new Map<string, string>();
  /** Bytes allowed across all values; writes beyond it throw like a browser. */
  limit = Infinity;
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    const used = [...this.m.entries()].reduce((n, [key, val]) => n + (key === k ? 0 : val.length), 0);
    if (used + v.length > this.limit) throw new DOMException("full", "QuotaExceededError");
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

const ls = new QuotaStorage();
const events: { collection: string; reason: string }[] = [];
const target = new EventTarget();
(globalThis as unknown as { window: unknown }).window = {
  localStorage: ls,
  dispatchEvent: (e: Event) => {
    events.push((e as CustomEvent).detail);
    return target.dispatchEvent(e);
  },
};

const { notebooks, overCap, MAX_LOCAL_ENTRIES } = await import("../lib/storage");
const { writeSync } = await import("../lib/sync-state");

function nb(i: number, pad = "") {
  return { schemaVersion: 2, id: `n${i}`, title: `N${i}${pad}`, createdAt: "c", updatedAt: `u${i}`, blocks: [] };
}

beforeEach(() => {
  ls.m.clear();
  ls.limit = Infinity;
  events.length = 0;
});

test("signed out, over the cap: nothing is removed, and the page is told", () => {
  for (let i = 0; i < MAX_LOCAL_ENTRIES + 3; i++) assert.equal(notebooks.save(nb(i)), true);
  assert.equal(notebooks.list().length, MAX_LOCAL_ENTRIES + 3);
  for (let i = 0; i < MAX_LOCAL_ENTRIES + 3; i++) assert.ok(notebooks.load(`n${i}`), `n${i} kept`);
  assert.deepEqual(overCap("notebooks").map((e) => e.id), ["n2", "n1", "n0"]);
  assert.deepEqual(events.at(-1), { collection: "notebooks", reason: "over_cap" });
});

test("over the cap: synced, unchanged notebooks go first; unsynced edits never", () => {
  for (let i = 0; i < MAX_LOCAL_ENTRIES; i++) notebooks.save(nb(i));
  writeSync("notebooks", "n0", { owner: "a", baseRevision: 3, dirty: true }); // edited, not pushed
  writeSync("notebooks", "n1", { owner: "a", baseRevision: 3, dirty: false }); // in the account
  writeSync("notebooks", "n2", { owner: "a", baseRevision: 1, dirty: true, rejected: "too_large" });
  notebooks.save(nb(100));
  assert.equal(notebooks.load("n1"), null, "the account has it; it is fetched again when opened");
  assert.ok(notebooks.load("n0"));
  assert.ok(notebooks.load("n2"));
  assert.equal(notebooks.list().length, MAX_LOCAL_ENTRIES);
  assert.equal(ls.getItem("mq:sync:v1:notebooks:n1"), null);
  assert.equal(events.length, 0);
});

test("browser full: evicts only what the account holds, else the write fails and says so", () => {
  for (let i = 0; i < 5; i++) notebooks.save(nb(i, i === 0 ? "y".repeat(600) : ""));
  ls.limit = [...ls.m.values()].reduce((n, v) => n + v.length, 0) + 150; // room for a sync record, not the 400-byte notebook
  assert.equal(notebooks.save(nb(9, "x".repeat(400))), false);
  for (let i = 0; i < 5; i++) assert.ok(notebooks.load(`n${i}`));
  assert.deepEqual(events.at(-1), { collection: "notebooks", reason: "full" });

  writeSync("notebooks", "n0", { owner: "a", baseRevision: 1, dirty: false });
  assert.equal(notebooks.save(nb(9, "x".repeat(400))), true);
  assert.equal(notebooks.load("n0"), null);
  for (let i = 1; i < 5; i++) assert.ok(notebooks.load(`n${i}`));
});
