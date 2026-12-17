// GET / PUT / DELETE /api/conversations/:id. See lib/server/doc-api.ts.
import { docRoutes, type IdParams } from "@/lib/server/doc-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: IdParams) {
  return docRoutes("conversations").get(req, (await params).id);
}

export async function PUT(req: Request, { params }: IdParams) {
  return docRoutes("conversations").put(req, (await params).id);
}

export async function DELETE(req: Request, { params }: IdParams) {
  return docRoutes("conversations").remove(req, (await params).id);
}
