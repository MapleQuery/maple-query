/**
 * When sign-in is on, and how to tell a session cookie is present.
 * Pure (no SDK, no Next imports) so tests/auth.test.ts can pin the rules.
 * The rules themselves are documented in lib/server/auth.ts.
 */

export const SESSION_COOKIE = "__Secure-neon-auth.session_token";

export interface AuthSettings {
  baseUrl: string;
  cookieSecret: string;
  google: boolean;
}

type Env = Record<string, string | undefined>;

/** The auth settings for this deployment, or null when sign-in is off. Pure. */
export function authSettings(env: Env = process.env): AuthSettings | null {
  if (env.VERCEL_ENV === "preview") return null;
  if (env.MQ_AUTH_DISABLED === "1") return null;
  const baseUrl = env.NEON_AUTH_BASE_URL;
  const cookieSecret = env.NEON_AUTH_COOKIE_SECRET;
  if (!baseUrl || !cookieSecret || cookieSecret.length < 32) return null;
  return {
    baseUrl,
    cookieSecret,
    // Google stays off until our own OAuth client is configured in Neon
    // Auth (design §9 step 8); then set AUTH_GOOGLE_ENABLED=1.
    google: env.AUTH_GOOGLE_ENABLED === "1",
  };
}

/** True if a Cookie header (or cookie names) carries a Neon Auth session token. Pure. */
export function hasSessionCookie(cookieNames: Iterable<string>): boolean {
  for (const name of cookieNames) if (name === SESSION_COOKIE) return true;
  return false;
}
