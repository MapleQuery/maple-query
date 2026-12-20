// The /api/mq relay (lib/server/relay.ts): identity reaches agent-service
// only from the server-side session, never from the browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { relay, upstreamHeaders, type RelayDeps } from "../lib/server/relay";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Seen = { url: string; headers: Record<string, string> };

function deps(userId: string | null | Error, seen: Seen[]): RelayDeps {
  return {
    base: "https://agent.example",
    token: "server-token",
    userId: async () => {
      if (userId instanceof Error) throw userId;
      return userId;
    },
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  };
}

/** A browser request carrying every identity header it could try to forge. */
function forged(pathname: string, method = "GET"): Request {
  return new Request(`https://maple-query.vercel.app/api/mq/${pathname}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-MQ-User": "00000000-0000-4000-8000-000000000000",
      "x-mq-user": "someone-else",
      Authorization: "Bearer stolen",
      Cookie: "__Secure-neon-auth.session_token=forged",
      "X-Forwarded-For": "1.2.3.4",
    },
    body: method === "GET" ? undefined : JSON.stringify({ q: 1 }),
  });
}

test("signed out: a browser-sent X-MQ-User never reaches upstream", async () => {
  const seen: Seen[] = [];
  const res = await relay(forged("corpus/stats"), ["corpus", "stats"], deps(null, seen));
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  const names = Object.keys(seen[0].headers).map((n) => n.toLowerCase());
  assert.ok(!names.includes("x-mq-user"), "no X-MQ-User without a session");
  assert.equal(seen[0].headers["Authorization"], "Bearer server-token", "the server token, not the browser's");
  assert.deepEqual(names.sort(), ["accept", "authorization", "content-type"]);
});

test("signed in: X-MQ-User is the session's app user id, not the browser's", async () => {
  const seen: Seen[] = [];
  const me = "4b0f6c3e-8f0e-4d0a-9a51-0c2f6a1b7e10";
  await relay(forged("sql/run", "POST"), ["sql", "run"], deps(me, seen));
  assert.equal(seen[0].headers["X-MQ-User"], me);
  assert.equal(
    Object.keys(seen[0].headers).filter((n) => n.toLowerCase() === "x-mq-user").length,
    1,
    "exactly one X-MQ-User",
  );
});

test("/chat streams with the same headers (X-MQ-User from the session only)", async () => {
  const seen: Seen[] = [];
  const res = await relay(forged("chat", "POST"), ["chat"], deps("app-user-1", seen));
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const body = await res.text();
  assert.ok(body.startsWith(": connecting"));
  assert.equal(seen[0].url, "https://agent.example/chat");
  assert.equal(seen[0].headers["X-MQ-User"], "app-user-1");
  assert.equal(seen[0].headers["Authorization"], "Bearer server-token");
  assert.ok(!("Cookie" in seen[0].headers) && !("cookie" in seen[0].headers), "cookies never go upstream");
});

test("a session lookup failure still answers the question, anonymously", async () => {
  const seen: Seen[] = [];
  const res = await relay(forged("corpus/stats"), ["corpus", "stats"], deps(new Error("db down"), seen));
  assert.equal(res.status, 200);
  assert.ok(!("X-MQ-User" in seen[0].headers));
});

test("paths outside the allowlist are 404 and never fetched", async () => {
  const seen: Seen[] = [];
  const res = await relay(forged("admin"), ["admin"], deps("u", seen));
  assert.equal(res.status, 404);
  assert.equal(seen.length, 0);
});

test("upstreamHeaders builds from scratch", () => {
  const h = upstreamHeaders(forged("chat", "POST"), "", null);
  assert.deepEqual(Object.keys(h).sort(), ["Accept", "Content-Type"]);
});

test("the route runs on Node with maxDuration 300 and passes the session resolver", () => {
  const src = readFileSync(path.join(root, "app/api/mq/[...path]/route.ts"), "utf8");
  assert.match(src, /export const runtime = "nodejs";/);
  assert.match(src, /export const maxDuration = 300;/);
  assert.match(src, /userId: currentAppUserId/);
  assert.match(src, /waitUntil: \(task\) => after\(task\)/, "the /chat/cancel call outlives the response");
  assert.doesNotMatch(src, /req\.headers\.get\(["']x-mq-user["']\)/i);
});

// ── browser disconnect reaches agent-service ──────────────────────────

type Held = {
  signal?: AbortSignal;
  bodyCancelled: boolean;
  turnHeader?: string;
  cancels: { url: string; body: string; auth?: string }[];
};

/** An upstream /chat that sends one frame, then holds the stream open;
 *  `/chat/cancel` calls are recorded. */
function heldUpstream(record: Held): RelayDeps["fetch"] {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (String(url).endsWith("/chat/cancel")) {
      record.cancels.push({ url: String(url), body: String(init?.body), auth: headers["Authorization"] });
      return new Response(JSON.stringify({ cancelled: true }), { headers: { "content-type": "application/json" } });
    }
    record.signal = init?.signal ?? undefined;
    record.turnHeader = headers["X-MQ-Turn"];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('event: turn_start\ndata: {"type":"turn_start"}\n\n'));
      },
      cancel() {
        record.bodyCancelled = true;
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<void> {
  let text = "";
  while (!text.includes(needle)) {
    const { done, value } = await reader.read();
    assert.ok(!done, `stream ended before ${needle}`);
    text += new TextDecoder().decode(value);
  }
}

function held(): Held {
  return { bodyCancelled: false, cancels: [] };
}

test("/chat: the browser cancelling the body aborts upstream and cancels the turn", async () => {
  const record = held();
  const tasks: Promise<unknown>[] = [];
  const res = await relay(forged("chat", "POST"), ["chat"], {
    ...deps(null, []),
    fetch: heldUpstream(record),
    newTurnId: () => "11111111-2222-4333-8444-555555555555",
    waitUntil: (t) => tasks.push(t),
  });
  const reader = res.body!.getReader();
  await readUntil(reader, "turn_start");
  assert.equal(record.turnHeader, "11111111-2222-4333-8444-555555555555", "X-MQ-Turn set by the relay");
  assert.ok(record.signal && !record.signal.aborted, "upstream open while the browser reads");
  assert.equal(tasks.length, 1, "the cancel call is kept alive with waitUntil");
  await reader.cancel();
  assert.ok(record.signal.aborted, "upstream fetch aborted");
  assert.ok(record.bodyCancelled, "upstream body cancelled");
  await Promise.all(tasks);
  assert.equal(record.cancels.length, 1);
  assert.equal(record.cancels[0].url, "https://agent.example/chat/cancel");
  assert.deepEqual(JSON.parse(record.cancels[0].body), { turn_id: "11111111-2222-4333-8444-555555555555" });
  assert.equal(record.cancels[0].auth, "Bearer server-token");
});

test("/chat: an aborted request signal aborts upstream and cancels the turn", async () => {
  const record = held();
  const tasks: Promise<unknown>[] = [];
  const browser = new AbortController();
  const req = new Request("https://maple-query.vercel.app/api/mq/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MQ-Turn": "browser-chosen" },
    body: JSON.stringify({ conversation_id: "c", question: "q" }),
    signal: browser.signal,
  });
  const res = await relay(req, ["chat"], {
    ...deps(null, []),
    fetch: heldUpstream(record),
    waitUntil: (t) => tasks.push(t),
  });
  const reader = res.body!.getReader();
  await readUntil(reader, "turn_start");
  assert.match(record.turnHeader ?? "", /^[0-9a-f-]{36}$/, "the relay's own id, not the browser's");
  browser.abort();
  assert.ok(record.signal?.aborted, "upstream fetch aborted");
  assert.ok(record.bodyCancelled, "upstream body cancelled");
  await Promise.all(tasks);
  assert.deepEqual(JSON.parse(record.cancels[0].body), { turn_id: record.turnHeader });
});

test("/chat: over a real socket, agent-service sees the disconnect and the cancel", async () => {
  const http = await import("node:http");
  let upstreamClosed!: () => void;
  const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
  let finishedNormally = false;
  let turnHeader = "";
  const cancelBodies: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/chat/cancel") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        cancelBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
      });
      return;
    }
    turnHeader = String(req.headers["x-mq-turn"]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: turn_start\ndata: {"type":"turn_start"}\n\n');
    // Never ends on its own: only a client disconnect closes it.
    res.on("close", () => {
      finishedNormally = res.writableFinished;
      upstreamClosed();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const tasks: Promise<unknown>[] = [];
  try {
    const res = await relay(forged("chat", "POST"), ["chat"], {
      ...deps(null, []),
      base: `http://127.0.0.1:${port}`,
      fetch,
      waitUntil: (t) => tasks.push(t),
    });
    const reader = res.body!.getReader();
    await readUntil(reader, "turn_start");
    await reader.cancel();
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream never saw the disconnect")), 3000)),
    ]);
    assert.equal(finishedNormally, false, "closed by the client, not completed");
    await Promise.all(tasks);
    assert.deepEqual(cancelBodies.map((b) => JSON.parse(b)), [{ turn_id: turnHeader }]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("/chat: a completed upstream stream passes through unchanged and cancels nothing", async () => {
  const frames = 'event: turn_start\ndata: {}\n\nevent: done\ndata: {"type":"done"}\n\n';
  const calls: string[] = [];
  const tasks: Promise<unknown>[] = [];
  const res = await relay(forged("chat", "POST"), ["chat"], {
    ...deps(null, []),
    fetch: (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(frames, { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
    waitUntil: (t) => tasks.push(t),
  });
  assert.equal(await res.text(), `: connecting\n\n${frames}`);
  await Promise.all(tasks);
  assert.deepEqual(calls, ["https://agent.example/chat"]);
});
