import { test } from "node:test";
import assert from "node:assert/strict";
import { exportAll } from "../lib/export-all";

const server: Record<string, unknown> = {
  "/api/notebooks": { items: [{ id: "n1" }, { id: "n2" }] },
  "/api/notebooks?trash=1": { items: [{ id: "n3" }] },
  "/api/conversations": { items: [{ id: "c1" }] },
  "/api/conversations?trash=1": { items: [] },
  "/api/notebooks/n1": { id: "n1", doc: { id: "n1", title: "account n1" } },
  "/api/notebooks/n2": { id: "n2", doc: { id: "n2", title: "account n2" } },
  "/api/notebooks/n3": { id: "n3", doc: { id: "n3", title: "trashed n3" } },
  "/api/conversations/c1": { id: "c1", doc: { id: "c1", title: "account c1" } },
};

test("every item in the account and on this device; this device's copy when it has changes", async () => {
  const progress: number[] = [];
  const file = await exportAll(
    {
      get: async (p) => {
        if (!(p in server)) throw new Error(`404 ${p}`);
        return server[p];
      },
      local: (k) =>
        k === "notebooks"
          ? [
              { id: "n1", doc: { id: "n1", title: "local n1, unsynced edit" }, unsynced: true },
              { id: "n2", doc: { id: "n2", title: "local n2, same" }, unsynced: false },
              { id: "n9", doc: { id: "n9", title: "only here" }, unsynced: true },
            ]
          : [],
      onProgress: (d) => progress.push(d),
    },
    new Date("2026-12-17T12:00:00Z"),
  );
  assert.equal(file.kind, "maplequery-export");
  assert.equal(file.exportedAt, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(
    (file.notebooks as { title: string }[]).map((n) => n.title),
    ["local n1, unsynced edit", "account n2", "only here"],
  );
  assert.deepEqual((file.trash.notebooks as { title: string }[]).map((n) => n.title), ["trashed n3"]);
  assert.deepEqual((file.conversations as { title: string }[]).map((n) => n.title), ["account c1"]);
  assert.equal(progress.length, 4);
});

test("a failed request fails the export instead of leaving items out", async () => {
  await assert.rejects(
    exportAll({
      get: async (p) => {
        if (p === "/api/notebooks/n2") throw new Error("503");
        return server[p];
      },
      local: () => [],
    }),
    /503/,
  );
});
