// GET / PUT / DELETE /api/notebooks/:id. See lib/server/doc-api.ts.
import { docRoutes, type IdParams } from "@/lib/server/doc-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: IdParams) {
  return docRoutes("notebooks").get(req, (await params).id);
}

export async function PUT(req: Request, { params }: IdParams) {
  return docRoutes("notebooks").put(req, (await params).id);
}

export async function DELETE(req: Request, { params }: IdParams) {
  return docRoutes("notebooks").remove(req, (await params).id);
}
