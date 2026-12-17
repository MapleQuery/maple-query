// GET /api/shares?notebookId= and POST /api/shares. See lib/server/share-api.ts.
import { shareRoutes } from "@/lib/server/share-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return shareRoutes().list(req);
}

export function POST(req: Request) {
  return shareRoutes().create(req);
}
