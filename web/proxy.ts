/**
 * Share links only (/s/<token>). The root `app/loading.tsx` makes every
 * page stream, so a page that calls notFound() has already sent 200. A
 * revoked, trashed or unknown link must be a real 404
 * (docs/design/accounts-postgres.md §5), so it's decided here, before the
 * page renders: a dead link is rewritten to a path no route matches, which
 * Next answers with the site's not-found page and status 404. All three
 * cases look the same. The page checks again (a link revoked in between).
 */
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/server/db";
import { sha256Hex } from "@/lib/server/envelope";
import { log } from "@/lib/server/http";
import { createRepo } from "@/lib/server/repo";

const TOKEN = /^\/s\/([A-Za-z0-9_-]{43})\/?$/;

export async function proxy(req: NextRequest) {
  const m = TOKEN.exec(req.nextUrl.pathname);
  const db = getDb();
  let live = false;
  if (m && db) {
    try {
      live = await createRepo(db).shareIsLive(sha256Hex(m[1]));
    } catch (e) {
      // Database unreachable: the page renders and reports it (error.tsx).
      log("share_check_failed", { error: e instanceof Error ? e.name : "unknown" });
      return NextResponse.next();
    }
  }
  if (live) return NextResponse.next();
  return NextResponse.rewrite(new URL("/_share-not-found", req.url));
}

export const config = { matcher: "/s/:path*" };
