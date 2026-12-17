"use client";

/**
 * The browser side of Neon Auth. It talks only to our same-origin
 * `/api/auth/*` proxy (app/api/auth/[...path]/route.ts), never to Neon
 * directly, and holds no secret: the session is an HttpOnly cookie.
 */
import { createAuthClient } from "@neon/auth/next";

export const authClient = createAuthClient();

/** Fired after sign-in or sign-out so the masthead re-reads /api/me. */
export const AUTH_CHANGED = "mq:auth-changed";

export function announceAuthChange(): void {
  window.dispatchEvent(new Event(AUTH_CHANGED));
}
