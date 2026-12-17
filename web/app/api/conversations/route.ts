// GET /api/conversations (add ?trash=1 for Trash): the signed-in user's list. See lib/server/doc-api.ts.
import { docRoutes } from "@/lib/server/doc-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return docRoutes("conversations").list(req);
}
