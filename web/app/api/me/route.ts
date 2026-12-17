/**
 * Who is signed in, for the masthead's account menu.
 *
 * `{ enabled: false }` when sign-in is off for this deployment (the menu
 * then renders nothing). Signed-out visitors get an answer without any
 * call to Neon (no session cookie, no lookup), so anonymous traffic never
 * wakes the database. Returns the email only to its own session.
 */
import { authSettings, currentUser } from "@/lib/server/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(): Promise<Response> {
  const settings = authSettings();
  if (!settings) return Response.json({ enabled: false }, { headers });
  const user = await currentUser();
  return Response.json(
    {
      enabled: true,
      google: settings.google,
      // `id` tags this browser's synced copies with their account (lib/sync-state.ts).
      user: user ? { id: user.authUserId, email: user.email, name: user.name } : null,
    },
    { headers },
  );
}
