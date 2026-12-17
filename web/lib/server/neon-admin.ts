/** The Neon management API, server-only. Used for account deletion only. */

/**
 * Account deletion, step 3: delete the user from Neon Auth (user, sessions,
 * linked accounts). Neon Auth's session API refuses this (Better Auth's
 * `delete-user` is off and can't be turned on), so it goes through the
 * Neon management API: `DELETE /projects/{project}/branches/{branch}/auth/users/{id}`
 * with `NEON_API_KEY` (server-only, Sensitive), `NEON_PROJECT_ID` (set by
 * the Vercel integration) and `NEON_BRANCH_ID` (else the project's default
 * branch).
 * - "deleted": done.
 * - "gone": no such user any more (an earlier attempt finished).
 * - "failed": not configured, or anything else; the account stays marked
 *   and the next request retries.
 */
export async function deleteAuthUser(authUserId: string, fetchFn: typeof fetch = fetch): Promise<"deleted" | "gone" | "failed"> {
  const key = process.env.NEON_API_KEY;
  const project = process.env.NEON_PROJECT_ID;
  const fail = (code: string, status: number | null = null) => {
    console.warn(JSON.stringify({ event: "auth_delete_failed", status, code }));
    return "failed" as const;
  };
  if (!key || !project) return fail("not_configured");
  const api = "https://console.neon.tech/api/v2";
  const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  try {
    let branch = process.env.NEON_BRANCH_ID;
    if (!branch) {
      const res = await fetchFn(`${api}/projects/${encodeURIComponent(project)}/branches`, { headers });
      if (!res.ok) return fail("branch_lookup", res.status);
      const body = (await res.json()) as { branches?: { id: string; default?: boolean }[] };
      branch = body.branches?.find((b) => b.default)?.id;
      if (!branch) return fail("no_default_branch");
    }
    const res = await fetchFn(
      `${api}/projects/${encodeURIComponent(project)}/branches/${encodeURIComponent(branch)}/auth/users/${encodeURIComponent(authUserId)}`,
      { method: "DELETE", headers },
    );
    if (res.ok) return "deleted";
    if (res.status === 404) return "gone";
    return fail("neon_api", res.status);
  } catch (e) {
    return fail(e instanceof Error ? e.name : "unknown");
  }
}
