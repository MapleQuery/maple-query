/**
 * Optional sign-in through Neon Auth (Managed Better Auth).
 * Design: docs/design/accounts-postgres.md §2.
 *
 * Sign-in is OFF unless all of these hold:
 * - `NEON_AUTH_BASE_URL` and `NEON_AUTH_COOKIE_SECRET` (32+ chars) are set;
 * - this is not a Vercel preview deployment (`VERCEL_ENV !== "preview"`):
 *   preview URLs change per PR and are not Neon Auth trusted domains, so
 *   previews run anonymous by design;
 * - `MQ_AUTH_DISABLED` is not "1" (a kill switch that needs no code change).
 * When off, every auth route 404s and the app behaves exactly as before.
 *
 * Anonymous traffic never reaches Neon: without the session cookie we
 * answer "signed out" ourselves instead of asking the auth server.
 */
import { createNeonAuth } from "@neon/auth/next/server";
import { cookies } from "next/headers";
import { getDb } from "./db";
import { createRepo } from "./repo";
import { authSettings, hasSessionCookie } from "./auth-settings";

export { authSettings, hasSessionCookie, SESSION_COOKIE, type AuthSettings } from "./auth-settings";

type NeonAuth = ReturnType<typeof createNeonAuth>;
let instance: { key: string; auth: NeonAuth } | null = null;

/** The Neon Auth server instance, or null when sign-in is off. */
export function getAuth(): NeonAuth | null {
  const s = authSettings();
  if (!s) return null;
  const key = `${s.baseUrl}|${s.cookieSecret}`;
  if (instance?.key !== key) {
    instance = {
      key,
      auth: createNeonAuth({ baseUrl: s.baseUrl, cookies: { secret: s.cookieSecret } }),
    };
  }
  return instance.auth;
}

export interface SessionUser {
  authUserId: string;
  email: string;
  name: string | null;
}

/**
 * The signed-in user for the current request, or null. Reads the signed
 * session cookie cache (the auth server is asked at most every 5 min).
 * Throws only on programming errors; an auth outage reads as signed out
 * and is logged, so the app keeps working anonymously (design §8).
 */
export async function currentUser(): Promise<SessionUser | null> {
  const auth = getAuth();
  if (!auth) return null;
  const jar = await cookies();
  if (!hasSessionCookie(jar.getAll().map((c) => c.name))) return null;
  const { data, error } = await auth.getSession();
  if (error) {
    console.warn(JSON.stringify({ event: "auth_session_unavailable", status: error.status ?? null, code: error.code ?? null }));
    return null;
  }
  const user = data?.user;
  if (!user?.id) return null;
  return { authUserId: user.id, email: user.email, name: user.name || null };
}

// auth user id -> app_users.id. The mapping never changes once made, so a
// per-instance cache saves a database round trip on every /chat turn.
const appUserIds = new Map<string, string>();

/**
 * `app_users.id` for the signed-in user, creating the row on first use
 * (idempotent), or null when signed out or accounts are unconfigured.
 */
export async function currentAppUserId(): Promise<string | null> {
  const user = await currentUser();
  if (!user) return null;
  const cached = appUserIds.get(user.authUserId);
  if (cached) return cached;
  const db = getDb();
  if (!db) return null;
  const row = await createRepo(db).ensureAppUser(user.authUserId);
  if (row.deleting) return null;
  if (appUserIds.size > 10_000) appUserIds.clear();
  appUserIds.set(user.authUserId, row.id);
  return row.id;
}

/** After account deletion: this instance stops sending the old id to the agent. */
export function forgetAppUser(authUserId: string): void {
  appUserIds.delete(authUserId);
}
