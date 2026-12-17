// Chat sync (lib/conversation-sync.ts): chats only grow, so two copies
// merge by their user messages and nothing is ever asked or lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT_PUSH_DELAY_MS, ConversationSync, migrateConversation, resolveChat } from "../lib/conversation-sync";
import type { StoredConversation } from "../lib/storage";
import type { HistoryMessage } from "../lib/types";
import { ACCT, Device, Server } from "./sync-fakes";

function chat(id: string, qs: string[], extra: Partial<StoredConversation> = {}): StoredConversation {
  const history: HistoryMessage[] = qs.flatMap((q) => [
    { role: "user" as const, content: q },
    { role: "tool" as const, tool_call_id: `t-${q}`, content: `{"rows":[1,2,3],"q":"${q}"}` },
    { role: "assistant" as const, content: `answer to ${q}` },
  ]);
  return {
    id,
    title: "Chat",
    createdAt: "c",
    updatedAt: `u${qs.length}`,
    history,
    evidenceByTurnId: Object.fromEntries(qs.map((q) => [q, [{ id: q, kind: "source", payload: { url: `https://x/${q}` }, createdAt: "c" }]])),
    ...extra,
  };
}

const CH = (s: Server) => new Device<StoredConversation>(s, (d) => new ConversationSync(d));
const fresh = { id: "fork-1", now: "n" };
const qs = (c: StoredConversation) => c.history.flatMap((m) => (m.role === "user" ? [m.content] : []));

test("resolveChat: behind → fast-forward either way, merging the notebook link and taking the newer title", () => {
  const short = chat("c", ["a"], { notebookId: "nb-1", title: "Old title", updatedAt: "u1" });
  const long = chat("c", ["a", "b"], { title: "New title", updatedAt: "u2" });
  const mineAhead = resolveChat(long, short, fresh);
  assert.deepEqual(qs(mineAhead.keep), ["a", "b"]);
  assert.equal(mineAhead.keep.notebookId, "nb-1");
  assert.equal(mineAhead.keep.title, "New title");
  assert.equal(mineAhead.fork, undefined);
  const theirsAhead = resolveChat(short, long, fresh);
  assert.deepEqual(qs(theirsAhead.keep), ["a", "b"]);
  assert.equal(theirsAhead.keep.notebookId, "nb-1");
  assert.equal(theirsAhead.fork, undefined);
});

test("resolveChat: diverged → the account's copy stays, this device's becomes a new chat, nothing lost", () => {
  const local = chat("c", ["a", "mine"]);
  const server = chat("c", ["a", "theirs"]);
  const r = resolveChat(local, server, fresh);
  assert.equal(r.keep, server);
  assert.equal(r.fork!.id, "fork-1");
  assert.equal(r.fork!.title, "Chat (continued on this device)");
  assert.deepEqual(r.fork!.history, local.history, "history kept exactly");
  assert.deepEqual(r.fork!.evidenceByTurnId, local.evidenceByTurnId, "sources kept exactly");
});

test("migrateConversation fills missing containers and never rewrites history or evidence", () => {
  const c = chat("c", ["a"]);
  const m = migrateConversation(JSON.parse(JSON.stringify(c)));
  assert.deepEqual(m, c);
  assert.deepEqual(migrateConversation({ id: "x" }).history, []);
});

test("a finished turn is pushed; another device that's behind fast-forwards silently", async () => {
  const s = new Server();
  const a = CH(s);
  const b = CH(s);
  await a.edit(chat("c1", ["a"]));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  assert.equal(await b.sync.open("c1"), "fetched");
  await a.edit(chat("c1", ["a", "b"]));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  assert.equal(await b.sync.open("c1"), "replaced");
  assert.deepEqual(qs(b.docs.get("c1")!), ["a", "b"]);
  assert.deepEqual(b.rec("c1"), { owner: ACCT, baseRevision: 2, dirty: false });
});

test("a device behind that adds a turn after the other: prefix → the account fast-forwards to the longer copy", async () => {
  const s = new Server();
  const a = CH(s);
  const b = CH(s);
  await a.edit(chat("c1", ["a"]));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.sync.open("c1");
  await a.edit(chat("c1", ["a", "b"], { notebookId: "nb-9" }));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.edit(chat("c1", ["a", "b", "c"])); // B has A's turn (same text) and one more
  await b.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.timers.advance(0);
  assert.equal(b.sync.status("c1").state, "synced");
  const stored = JSON.parse(s.rows.get("c1")!.doc) as StoredConversation;
  assert.deepEqual(qs(stored), ["a", "b", "c"]);
  assert.equal(stored.notebookId, "nb-9", "the link set on A survives");
});

test("continued on two devices offline: B's turns become a new chat, both in the account", async () => {
  const s = new Server();
  const a = CH(s);
  const b = CH(s);
  await a.edit(chat("c1", ["a"]));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.sync.open("c1");
  await a.edit(chat("c1", ["a", "from A"]));
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.edit(chat("c1", ["a", "from B"]));
  await b.timers.advance(CHAT_PUSH_DELAY_MS);
  await b.timers.advance(CHAT_PUSH_DELAY_MS);
  assert.notEqual(b.sync.status("c1").state, "conflict", "chats never block on a choice");
  assert.deepEqual(qs(b.docs.get("c1")!), ["a", "from A"]);
  const forkId = [...b.docs.keys()].find((k) => k !== "c1")!;
  assert.deepEqual(qs(b.docs.get(forkId)!), ["a", "from B"]);
  assert.deepEqual(qs(JSON.parse(s.rows.get(forkId)!.doc)), ["a", "from B"]);
  assert.deepEqual(qs(JSON.parse(s.rows.get("c1")!.doc)), ["a", "from A"]);
});

test("a chat over the size limit is kept on the device and marked, not dropped", async () => {
  const s = new Server();
  const a = CH(s);
  const big = chat("big", ["a"], { title: "x".repeat(6000) });
  await a.edit(big);
  await a.timers.advance(CHAT_PUSH_DELAY_MS);
  assert.deepEqual(a.sync.status("big"), { state: "rejected", reason: "too_large" });
  assert.deepEqual(a.docs.get("big"), big);
});
