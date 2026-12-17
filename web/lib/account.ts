"use client";
/**
 * Who is signed in, as the browser sees it: one `/api/me` call per page,
 * shared by the account menu and the sync engine, and asked again after
 * sign-in or sign-out (`AUTH_CHANGED`).
 */
import { AUTH_CHANGED } from "./auth-client";

export type Me =
  | { enabled: false }
  | { enabled: true; google: boolean; user: { id: string; email: string; name: string | null } | null };

let pending: Promise<Me> | null = null;

async function fetchMe(): Promise<Me> {
  try {
    const res = await fetch("/api/me", { cache: "no-store" });
    if (!res.ok) throw new Error(`/api/me ${res.status}`);
    return (await res.json()) as Me;
  } catch (err) {
    // Not fatal: the app works signed out.
    console.warn("account unavailable:", err instanceof Error ? err.message : err);
    pending = null; // ask again next time
    return { enabled: false };
  }
}

export function getMe(): Promise<Me> {
  pending ??= fetchMe();
  return pending;
}

/** The signed-in account's id, or null (signed out, or accounts off). */
export async function accountId(): Promise<string | null> {
  const me = await getMe();
  return me.enabled && me.user ? me.user.id : null;
}

if (typeof window !== "undefined") {
  window.addEventListener(AUTH_CHANGED, () => {
    pending = null;
  });
}
