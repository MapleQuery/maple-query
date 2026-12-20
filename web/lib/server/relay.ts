/**
 * Server-side relay to agent-service (used by app/api/mq/[...path]/route.ts).
 *
 * The bearer token used to ship in the browser bundle as a
 * `NEXT_PUBLIC_` variable, which made it public by construction: anyone
 * could read it out of the JS and call the API directly. The browser now
 * calls this route, and the token is added here, on the server, from an
 * env var the client bundle never sees.
 *
 * Only the paths the web app uses are relayed, so this is not a general
 * proxy onto the service.
 *
 * Identity: upstream headers are built from an empty object. Only
 * `Content-Type` and `Accept` are copied from the browser; `Authorization`
 * and `X-MQ-User` are set here, from server env and the server-side
 * session. A browser-sent `X-MQ-User` (or `Authorization`) never reaches
 * agent-service. tests/relay.test.ts pins this.
 */

export const ALLOWED = [
  /^chat$/,
  /^sql\/run$/,
  /^corpus\/stats$/,
  /^datasets(\/[^/]+(\/(columns|documents))?)?$/,
  /^politicians(\/[a-z0-9-]+)?$/,
];

export interface RelayDeps {
  /** agent-service base URL, no trailing slash; null when unconfigured. */
  base: string | null;
  /** Bearer token (server env). Empty string sends no Authorization. */
  token: string;
  /** `app_users.id` of the signed-in user, or null. Called once per request. */
  userId: () => Promise<string | null>;
  fetch: typeof fetch;
  /**
   * Keeps work alive after the response has ended (Next's `after`, which
   * uses Vercel's waitUntil). Used for the `/chat/cancel` call. Omitted
   * in tests, where the promise simply runs.
   */
  waitUntil?: (task: Promise<unknown>) => void;
  /** Fresh id for one `/chat` request (`X-MQ-Turn`). Default: a random UUID. */
  newTurnId?: () => string;
}

/** Upstream headers, from scratch. Pure. */
export function upstreamHeaders(req: Request, token: string, userId: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  const contentType = req.headers.get("content-type");
  if (contentType) headers["Content-Type"] = contentType;
  const accept = req.headers.get("accept");
  if (accept) headers["Accept"] = accept;
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (userId) headers["X-MQ-User"] = userId;
  return headers;
}

async function resolveUser(deps: RelayDeps): Promise<string | null> {
  try {
    return await deps.userId();
  } catch (err) {
    // The user id only labels analytics and logs upstream; a database or
    // auth outage must not stop a question being answered. Logged, not dropped.
    console.warn(
      JSON.stringify({ event: "relay_user_unresolved", error: err instanceof Error ? err.name : "unknown" }),
    );
    return null;
  }
}

export async function relay(req: Request, path: string[], deps: RelayDeps): Promise<Response> {
  const joined = path.join("/");
  if (!ALLOWED.some((re) => re.test(joined))) {
    return new Response("not found", { status: 404 });
  }
  if (!deps.base) {
    return new Response("MAPLEQUERY_API_BASE_URL is not configured", { status: 500 });
  }
  const search = new URL(req.url).search;
  const headers = upstreamHeaders(req, deps.token, await resolveUser(deps));

  const init: RequestInit = {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text(),
    signal: req.signal,
  };

  if (joined === "chat") return chatStream(`${deps.base}/chat${search}`, init, deps, req.signal);

  const upstream = await deps.fetch(`${deps.base}/${joined}${search}`, init);

  const out = new Headers();
  for (const name of ["content-type", "cache-control"]) {
    const v = upstream.headers.get(name);
    if (v) out.set(name, v);
  }
  // Keep proxies between here and the browser from buffering the stream.
  if (out.get("content-type")?.includes("text/event-stream")) {
    out.set("cache-control", "no-cache, no-transform");
    out.set("x-accel-buffering", "no");
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/**
 * `/chat`, answered before agent-service has answered.
 *
 * The service scales to zero, and a cold start can be slow. So the stream
 * opens at once with an SSE comment (which the client ignores), then the
 * upstream body is piped through. An upstream failure becomes an `error`
 * event, which the chat already renders, since the status line has been
 * sent by then. On the Node runtime the whole stream may run up to the
 * route's `maxDuration` (300 s on Hobby), well past the agent's ceiling.
 *
 * When the browser goes away (tab closed, Stop, navigation), agent-service
 * must stop the turn instead of paying for the rest of it. Two signals
 * say the browser left: Next cancels this response body (`cancel`
 * below), or `req.signal` aborts. Either one
 *  - aborts the upstream fetch, which is enough for a directly reachable
 *    agent-service; and
 *  - sends `POST /chat/cancel` naming this request's `X-MQ-Turn` id,
 *    because Cloud Run's front end does not pass the disconnect on to the
 *    container (it keeps reading the stream to the end). The call runs
 *    under `waitUntil`, after the response is over.
 */
function chatStream(url: string, init: RequestInit, deps: RelayDeps, clientSignal: AbortSignal): Response {
  const fetchImpl = deps.fetch;
  const encoder = new TextEncoder();
  const upstreamAbort = new AbortController();
  const turnId = (deps.newTurnId ?? (() => crypto.randomUUID()))();
  const headers = { ...(init.headers as Record<string, string>), "X-MQ-Turn": turnId };

  // Resolves once: true when the browser left before the stream ended.
  let settle: (browserLeft: boolean) => void = () => undefined;
  const settled = new Promise<boolean>((resolve) => (settle = resolve));
  const cancelTask = settled.then((browserLeft) => (browserLeft ? cancelTurn(deps, turnId) : undefined));
  if (deps.waitUntil) deps.waitUntil(cancelTask);

  let beat: ReturnType<typeof setInterval> | undefined;
  const abortUpstream = () => {
    clearInterval(beat);
    upstreamAbort.abort();
    settle(true);
  };
  if (clientSignal.aborted) abortUpstream();
  else clientSignal.addEventListener("abort", abortUpstream, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(": connecting\n\n"));
      // Keep the connection visibly alive through a slow cold start.
      beat = setInterval(() => {
        controller.enqueue(encoder.encode(": waiting\n\n"));
      }, 10_000);
      try {
        const upstream = await fetchImpl(url, { ...init, headers, signal: upstreamAbort.signal });
        clearInterval(beat);
        if (!upstream.ok || !upstream.body) {
          const detail = (await upstream.text()).slice(0, 300);
          const frame = {
            message: `agent-service ${upstream.status}: ${detail}`,
            retryable: upstream.status >= 500,
          };
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(frame)}\n\n`));
          controller.close();
          settle(false);
          return;
        }
        const reader = upstream.body.getReader();
        // Aborting the fetch errors its body in undici; cancelling the
        // reader too closes the upstream connection on any fetch.
        upstreamAbort.signal.addEventListener(
          "abort",
          () => {
            reader.cancel().catch(() => undefined);
          },
          { once: true },
        );
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        controller.close();
        settle(false);
      } catch (err) {
        clearInterval(beat);
        // The browser left and the upstream request was aborted on its
        // behalf: nobody is listening for an error frame.
        if (upstreamAbort.signal.aborted) return;
        settle(false);
        const frame = { message: `agent-service unreachable: ${String(err)}`, retryable: true };
        try {
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(frame)}\n\n`));
          controller.close();
        } catch {
          // The client already went away; nothing is left to tell.
        }
      }
    },
    cancel() {
      abortUpstream();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

/**
 * Tell agent-service to stop a turn whose browser left. Best effort: the
 * call can land on another Cloud Run instance than the turn (the turn
 * registry is per instance), and a failure only costs the rest of that
 * turn. Logged either way.
 */
async function cancelTurn(deps: RelayDeps, turnId: string): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (deps.token) headers["Authorization"] = `Bearer ${deps.token}`;
  try {
    const res = await deps.fetch(`${deps.base}/chat/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ turn_id: turnId }),
    });
    const body = res.ok ? ((await res.json()) as { cancelled?: boolean }) : null;
    console.info(
      JSON.stringify({ event: "relay_turn_cancel", status: res.status, cancelled: body?.cancelled ?? null }),
    );
  } catch (err) {
    console.warn(
      JSON.stringify({ event: "relay_turn_cancel_failed", error: err instanceof Error ? err.name : "unknown" }),
    );
  }
}
