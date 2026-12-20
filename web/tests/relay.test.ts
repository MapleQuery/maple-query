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
  assert.doesNotMatch(src, /req\.headers\.get\(["']x-mq-user["']\)/i);
});

// ── browser disconnect reaches agent-service ──────────────────────────

/** An upstream /chat that sends one frame, then holds the stream open. */
function heldUpstream(record: { signal?: AbortSignal; bodyCancelled: boolean }): RelayDeps["fetch"] {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    record.signal = init?.signal ?? undefined;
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

test("/chat: the browser cancelling the body aborts the upstream request", async () => {
  const record: { signal?: AbortSignal; bodyCancelled: boolean } = { bodyCancelled: false };
  const res = await relay(forged("chat", "POST"), ["chat"], {
    ...deps(null, []),
    fetch: heldUpstream(record),
  });
  const reader = res.body!.getReader();
  await readUntil(reader, "turn_start");
  assert.ok(record.signal && !record.signal.aborted, "upstream open while the browser reads");
  await reader.cancel();
  assert.ok(record.signal.aborted, "upstream fetch aborted");
  assert.ok(record.bodyCancelled, "upstream body cancelled");
});

test("/chat: an aborted request signal aborts the upstream request", async () => {
  const record: { signal?: AbortSignal; bodyCancelled: boolean } = { bodyCancelled: false };
  const browser = new AbortController();
  const req = new Request("https://maple-query.vercel.app/api/mq/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversation_id: "c", question: "q" }),
    signal: browser.signal,
  });
  const res = await relay(req, ["chat"], { ...deps(null, []), fetch: heldUpstream(record) });
  const reader = res.body!.getReader();
  await readUntil(reader, "turn_start");
  browser.abort();
  assert.ok(record.signal?.aborted, "upstream fetch aborted");
  assert.ok(record.bodyCancelled, "upstream body cancelled");
});

test("/chat: over a real socket, agent-service sees the disconnect", async () => {
  const http = await import("node:http");
  let upstreamClosed!: () => void;
  const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
  let finishedNormally = false;
  const server = http.createServer((req, res) => {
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
  try {
    const res = await relay(forged("chat", "POST"), ["chat"], {
      ...deps(null, []),
      base: `http://127.0.0.1:${port}`,
      fetch,
    });
    const reader = res.body!.getReader();
    await readUntil(reader, "turn_start");
    await reader.cancel();
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream never saw the disconnect")), 3000)),
    ]);
    assert.equal(finishedNormally, false, "closed by the client, not completed");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("/chat: a completed upstream stream passes through unchanged", async () => {
  const frames = 'event: turn_start\ndata: {}\n\nevent: done\ndata: {"type":"done"}\n\n';
  const res = await relay(forged("chat", "POST"), ["chat"], {
    ...deps(null, []),
    fetch: (async () =>
      new Response(frames, { headers: { "content-type": "text/event-stream" } })) as typeof fetch,
  });
  assert.equal(await res.text(), `: connecting\n\n${frames}`);
});
