// Delete my account (lib/server/account-api.ts), with a fake repository and auth.
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountHandlers, resolveOwner, type AccountDeps } from "../lib/server/account-api";

const ORIGIN = "http://localhost:3000";

function world() {
  const state = {
    marked: false,
    rows: { notebooks: 3, conversations: 2, shares: 1 },
    authUser: true as boolean,
    authFails: 0,
    calls: [] as string[],
  };
  const deps: AccountDeps = {
    enabled: () => true,
    user: async () => (state.authUser ? { authUserId: "auth-1", email: "Ada@Example.ca", name: null } : null),
    repo: () => ({
      ensureAppUser: async () => ({ id: "owner-1", deleting: state.marked }),
      beginAccountDeletion: async () => {
        state.calls.push("mark");
        state.marked = true;
      },
      deleteAccountData: async () => {
        state.calls.push("data");
        const r = { ...state.rows };
        state.rows = { notebooks: 0, conversations: 0, shares: 0 };
        return r;
      },
    }),
    deleteAuthUser: async () => {
      state.calls.push("auth");
      if (state.authFails > 0) {
        state.authFails -= 1;
        return "failed";
      }
      if (!state.authUser) return "gone";
      state.authUser = false;
      return "deleted";
    },
  };
  return { state, deps };
}

function del(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/account/delete`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("the email must be typed to confirm; nothing is touched otherwise", async () => {
  const { state, deps } = world();
  const h = accountHandlers(deps);
  assert.equal((await h.remove(del({ confirm: "someone@else.ca" }))).status, 422);
  assert.equal((await h.remove(del({}))).status, 422);
  assert.equal((await h.remove(del({ confirm: "ada@example.ca" }, "https://evil.example"))).status, 403);
  assert.deepEqual(state.calls, []);
});

test("delete: marked, data gone, auth user gone; the email matches case-insensitively", async () => {
  const { state, deps } = world();
  const res = await accountHandlers(deps).remove(del({ confirm: " ada@example.ca " }));
  assert.equal(res.status, 200);
  assert.deepEqual(state.calls, ["mark", "data", "auth"]);
  assert.deepEqual(state.rows, { notebooks: 0, conversations: 0, shares: 0 });
  assert.equal(state.authUser, false);
  // A request on a session the auth server still honours briefly: no fresh account, finished again.
  state.authUser = true; // the cookie cache still names the user
  const again = await resolveOwner(deps);
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.response.status, 403);
});

test("interrupted after step 2: the next request finishes it", async () => {
  const { state, deps } = world();
  state.authFails = 1; // Neon Auth unavailable once
  const res = await accountHandlers(deps).remove(del({ confirm: "ada@example.ca" }));
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { reason: "auth_delete_failed" });
  assert.equal(state.marked, true);
  assert.deepEqual(state.rows, { notebooks: 0, conversations: 0, shares: 0 }, "data went in step 2");
  assert.equal(state.authUser, true);

  // Any account request from that session: refused, and the deletion completes.
  const owner = await resolveOwner(deps);
  assert.equal(!owner.ok && owner.response.status, 403);
  assert.deepEqual(!owner.ok && (await owner.response.json()), { reason: "account_deleting" });
  assert.equal(state.authUser, false);
  assert.deepEqual(state.calls, ["mark", "data", "auth", "data", "auth"]);

  // Retrying the delete itself after that: signed out, nothing left to do.
  assert.equal((await accountHandlers(deps).remove(del({ confirm: "ada@example.ca" }))).status, 401);
});

test("an unmarked account resolves to its owner id", async () => {
  const { deps } = world();
  assert.deepEqual(await resolveOwner(deps), { ok: true, ownerId: "owner-1" });
  assert.equal(!(await resolveOwner({ ...deps, enabled: () => false })).ok, true);
});

test("deleteAuthUser: the Neon API, default branch when none is set; 404 is already gone; unconfigured fails", async () => {
  const { deleteAuthUser } = await import("../lib/server/neon-admin");
  const saved = { ...process.env };
  const seen: string[] = [];
  const fake = (statuses: number[]) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${String(url)}`);
      const s = statuses.shift() ?? 500;
      const body = String(url).endsWith("/branches") ? { branches: [{ id: "br-x" }, { id: "br-main", default: true }] } : {};
      return new Response(JSON.stringify(body), { status: s });
    }) as typeof fetch;
  try {
    delete process.env.NEON_API_KEY;
    assert.equal(await deleteAuthUser("u1", fake([200])), "failed");
    assert.deepEqual(seen, []);

    process.env.NEON_API_KEY = "k";
    process.env.NEON_PROJECT_ID = "p1";
    delete process.env.NEON_BRANCH_ID;
    assert.equal(await deleteAuthUser("u1", fake([200, 200])), "deleted");
    assert.deepEqual(seen, [
      "GET https://console.neon.tech/api/v2/projects/p1/branches",
      "DELETE https://console.neon.tech/api/v2/projects/p1/branches/br-main/auth/users/u1",
    ]);
    seen.length = 0;
    process.env.NEON_BRANCH_ID = "br-set";
    assert.equal(await deleteAuthUser("u1", fake([404])), "gone");
    assert.equal(await deleteAuthUser("u1", fake([503])), "failed");
    assert.deepEqual(seen, [
      "DELETE https://console.neon.tech/api/v2/projects/p1/branches/br-set/auth/users/u1",
      "DELETE https://console.neon.tech/api/v2/projects/p1/branches/br-set/auth/users/u1",
    ]);
  } finally {
    for (const k of ["NEON_API_KEY", "NEON_PROJECT_ID", "NEON_BRANCH_ID"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
