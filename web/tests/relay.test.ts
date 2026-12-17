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
