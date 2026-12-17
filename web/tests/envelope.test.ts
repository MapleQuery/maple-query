// The envelope check (lib/server/envelope.ts): the only part of a stored
// document the server reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkEnvelope, MAX_DOC_BYTES, sha256Hex } from "../lib/server/envelope";
import { classifyDbError } from "../lib/server/db";

const ID = "4b0f6c3e-8f0e-4d0a-9a51-0c2f6a1b7e10";

function nb(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ id: ID, title: "Housing starts", createdAt: "", updatedAt: "", blocks: [], ...extra });
}

test("a well-formed notebook passes, with hash and size of the exact bytes sent", () => {
  const json = nb();
  const r = checkEnvelope("notebooks", ID, json);
  assert.ok(r.ok);
  assert.equal(r.env.sha256, sha256Hex(json));
  assert.equal(r.env.bytes, Buffer.byteLength(json));
  assert.equal(r.env.schemaVersion, 1, "absent schemaVersion means 1");
  assert.equal(r.env.title, "Housing starts");
});

test("bytes count UTF-8, not UTF-16 code units", () => {
  const json = nb({ title: "Québec — été" });
  const r = checkEnvelope("notebooks", ID, json);
  assert.ok(r.ok);
  assert.equal(r.env.bytes, new TextEncoder().encode(json).length);
});

test("rejections carry a named reason", () => {
  const cases: [string, string, string][] = [
    ["not-a-uuid", nb(), "bad_id"],
    [ID, "{not json", "malformed"],
    [ID, "[]", "malformed"],
    [ID, JSON.stringify({ id: ID, title: "x" }), "malformed"],
    [ID, nb({ id: "4b0f6c3e-8f0e-4d0a-9a51-000000000000" }), "id_mismatch"],
    [ID, nb({ title: "x".repeat(301) }), "title_too_long"],
    [ID, nb({ schemaVersion: 0 }), "bad_schema_version"],
    [ID, nb({ schemaVersion: 1.5 }), "bad_schema_version"],
    [ID, nb({ schemaVersion: "2" }), "bad_schema_version"],
    [ID, nb({ pad: "x".repeat(MAX_DOC_BYTES) }), "too_large"],
  ];
  for (const [id, json, reason] of cases) {
    const r = checkEnvelope("notebooks", id, json);
    assert.equal(r.ok, false, `${reason} should be rejected`);
    if (!r.ok) assert.equal(r.reason, reason);
  }
});

test("a 300-character title passes (the CHECK constraint's limit)", () => {
  assert.ok(checkEnvelope("notebooks", ID, nb({ title: "é".repeat(300) })).ok);
});

test("chats need a history array; turn_count counts user messages", () => {
  const chat = JSON.stringify({
    id: ID,
    title: "Chat",
    history: [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "tool", content: "c" },
      { role: "user", content: "d" },
    ],
    evidenceByTurnId: {},
  });
  const r = checkEnvelope("conversations", ID, chat);
  assert.ok(r.ok);
  assert.equal(r.env.turnCount, 2);
  const noHistory = checkEnvelope("conversations", ID, nb());
  assert.equal(noHistory.ok, false);
});

test("database outages are told apart from bugs", () => {
  assert.equal(classifyDbError({ code: "53000" }), "db_suspended");
  assert.equal(classifyDbError({ status: 402 }), "db_suspended");
  assert.equal(classifyDbError({ code: "08006" }), "db_unavailable");
  assert.equal(classifyDbError({ status: 503 }), "db_unavailable");
  assert.equal(classifyDbError({ name: "TimeoutError" }), "db_unavailable");
  assert.equal(classifyDbError(new TypeError("fetch failed")), "db_unavailable");
  assert.equal(classifyDbError({ code: "23505" }), null, "a unique violation is a bug, not an outage");
  assert.equal(classifyDbError(null), null);
});
