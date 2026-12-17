// Daily trash purge, called by Vercel Cron (web/vercel.json). See lib/server/cron.ts.
import { purgeTrashHandler } from "@/lib/server/cron";
import { appRepo } from "@/lib/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return purgeTrashHandler(req, { secret: process.env.CRON_SECRET, repo: appRepo });
}
