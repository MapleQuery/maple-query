/**
 * A same-site path to return to after sign-in; anything else becomes "/".
 * Pure, so the open-redirect rules are unit-tested (tests/auth.test.ts).
 */
export function safeNext(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (raw.startsWith("/sign-in") || raw.startsWith("/api/")) return "/";
  return raw;
}
