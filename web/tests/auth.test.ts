// When sign-in is on (lib/server/auth-settings.ts) and where it may send
// people afterwards (lib/safe-next.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authSettings, hasSessionCookie, SESSION_COOKIE } from "../lib/server/auth-settings";
import { safeNext } from "../lib/safe-next";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const on = {
  NEON_AUTH_BASE_URL: "https://ep-x.neonauth.example/neondb/auth",
  NEON_AUTH_COOKIE_SECRET: "x".repeat(32),
};

test("sign-in is on in production and development when configured", () => {
  assert.ok(authSettings({ ...on, VERCEL_ENV: "production" }));
  assert.ok(authSettings({ ...on, VERCEL_ENV: "development" }));
  assert.ok(authSettings({ ...on }), "local next dev without VERCEL_ENV");
});

test("sign-in is off on preview deployments, even if configured", () => {
  assert.equal(authSettings({ ...on, VERCEL_ENV: "preview" }), null);
});

test("sign-in is off when unconfigured, with a short secret, or with the kill switch", () => {
  assert.equal(authSettings({}), null);
  assert.equal(authSettings({ NEON_AUTH_BASE_URL: on.NEON_AUTH_BASE_URL }), null);
  assert.equal(authSettings({ ...on, NEON_AUTH_COOKIE_SECRET: "short" }), null);
  assert.equal(authSettings({ ...on, MQ_AUTH_DISABLED: "1" }), null);
});

test("Google stays off until explicitly enabled", () => {
  assert.equal(authSettings(on)?.google, false);
  assert.equal(authSettings({ ...on, AUTH_GOOGLE_ENABLED: "1" })?.google, true);
});

test("only the session token cookie counts as a session", () => {
  assert.equal(hasSessionCookie([SESSION_COOKIE]), true);
  assert.equal(hasSessionCookie(["__Secure-neon-auth.local.session_data", "ph_x"]), false);
  assert.equal(hasSessionCookie([]), false);
});

test("safeNext allows same-site paths only", () => {
  assert.equal(safeNext("/notebook/abc?x=1"), "/notebook/abc?x=1");
  for (const bad of [null, undefined, "", "https://evil.example", "//evil.example", "/\\evil.example", "/sign-in", "/api/auth/x", "javascript:alert(1)"]) {
    assert.equal(safeNext(bad), "/", String(bad));
  }
});

test("no client bundle can read the auth secret: it is never NEXT_PUBLIC_ and only lib/server reads it", () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (["node_modules", ".next", "tests"].includes(name) || name.startsWith(".")) continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && readFileSync(p, "utf8").includes("NEON_AUTH_COOKIE_SECRET")) {
        if (!p.startsWith(path.join(root, "lib/server") + path.sep)) offenders.push(path.relative(root, p));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
