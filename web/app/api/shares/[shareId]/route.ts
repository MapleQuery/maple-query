// POST /api/shares/:id (update the shared copy) and DELETE (revoke). See lib/server/share-api.ts.
import { shareRoutes, type ShareParams } from "@/lib/server/share-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: ShareParams) {
  return shareRoutes().update(req, (await params).shareId);
}

export async function DELETE(req: Request, { params }: ShareParams) {
  return shareRoutes().revoke(req, (await params).shareId);
}
