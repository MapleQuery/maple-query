// POST /api/account/delete {confirm: "<email>"}. See lib/server/account-api.ts.
import { accountHandlers } from "@/lib/server/account-api";
import { accountDeps } from "@/lib/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const h = accountHandlers(accountDeps);

export function POST(req: Request) {
  return h.remove(req);
}
