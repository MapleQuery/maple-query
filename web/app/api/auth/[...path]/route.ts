/**
 * Neon Auth's API, proxied same-origin (sign-in codes, session, sign-out).
 * 404 whenever sign-in is off for this deployment (preview, unconfigured,
 * or the MQ_AUTH_DISABLED kill switch): see lib/server/auth.ts.
 */
import { getAuth } from "@/lib/server/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };
type Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

function forward(method: Method) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    const auth = getAuth();
    if (!auth) return new Response("not found", { status: 404 });
    const res = await auth.handler()[method](req, ctx);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  };
}

export const GET = forward("GET");
export const POST = forward("POST");
export const PUT = forward("PUT");
export const DELETE = forward("DELETE");
export const PATCH = forward("PATCH");
