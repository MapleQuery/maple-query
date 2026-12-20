/**
 * Server-side relay to agent-service. The logic, and why the browser
 * can't spoof identity, is in lib/server/relay.ts.
 *
 * Node runtime (not edge): reading the Neon Auth session needs it, and on
 * Vercel's Node runtime with Fluid compute a streamed `/chat` response
 * can run up to `maxDuration` (300 s, the Hobby maximum), well past a
 * research turn. The stream still opens at once with `: connecting`, so a
 * cold agent doesn't leave the browser waiting on the first byte.
 */
import { after } from "next/server";
import { relay } from "@/lib/server/relay";
import { currentAppUserId } from "@/lib/server/auth";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

async function handler(
  req: Request,
  { params }: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await params;
  const raw = process.env.MAPLEQUERY_API_BASE_URL;
  return relay(req, path, {
    base: raw ? raw.replace(/\/+$/, "") : null,
    token: process.env.MAPLEQUERY_API_TOKEN ?? "",
    userId: currentAppUserId,
    fetch,
    // Runs the `/chat/cancel` call after a browser leaves mid-answer.
    waitUntil: (task) => after(task),
  });
}

export { handler as GET, handler as POST };
