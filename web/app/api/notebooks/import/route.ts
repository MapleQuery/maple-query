// POST /api/notebooks/import: first-sign-in import, up to 20 per call. See lib/server/doc-api.ts.
import { docRoutes } from "@/lib/server/doc-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return docRoutes("notebooks").importDocs(req);
}
