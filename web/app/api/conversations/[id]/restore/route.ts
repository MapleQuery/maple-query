// POST /api/conversations/:id/restore: out of Trash. See lib/server/doc-api.ts.
import { docRoutes, type IdParams } from "@/lib/server/doc-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: IdParams) {
  return docRoutes("conversations").restore(req, (await params).id);
}
