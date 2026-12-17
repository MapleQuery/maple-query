// Structural rules for the account API (docs/design/accounts-postgres.md §6):
// every mutating route checks the Origin, owner ids come only from the
// session, and the purge cron is wired to a daily schedule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function routes(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) routes(p, out);
    else if (name === "route.ts") out.push(p);
  }
  return out;
}

/** Routes outside the account API: Neon Auth's proxy, the agent relay, the cron (bearer secret). */
const NOT_ACCOUNT_API = ["app/api/auth/", "app/api/mq/", "app/api/cron/", "app/api/me/"];

test("every mutating account route goes through assertSameOrigin", () => {
  const offenders: string[] = [];
  for (const file of routes(path.join(root, "app/api"))) {
    const rel = path.relative(root, file);
    if (NOT_ACCOUNT_API.some((p) => rel.startsWith(p))) continue;
    const src = readFileSync(file, "utf8");
    if (!/export (async )?function (PUT|POST|DELETE|PATCH)\b/.test(src)) continue;
    // Either checks itself, or delegates to the document handlers (checked below).
    if (!/assertSameOrigin\(/.test(src) && !/docRoutes\(/.test(src) && !/accountHandlers\(|shareRoutes\(/.test(src)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, []);
});

/** Methods of the object a handler factory returns, and whether each calls assertSameOrigin first. */
function handlerMethods(file: string): Map<string, boolean> {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out = new Map<string, boolean>();
  const visit = (n: ts.Node) => {
    if (ts.isMethodDeclaration(n) && n.body) {
      const first = n.body.statements[0];
      const text = first ? first.getText(src) : "";
      out.set(n.name.getText(src), /assertSameOrigin\(/.test(text));
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

test("doc-api: put, remove, restore and importDocs check the Origin first; reads don't need to", () => {
  const m = handlerMethods(path.join(root, "lib/server/doc-api.ts"));
  for (const name of ["put", "remove", "restore", "importDocs"]) {
    assert.equal(m.get(name), true, `${name} must start with assertSameOrigin`);
  }
  for (const name of ["list", "get"]) assert.ok(m.has(name));
});

test("share-api: create, update and revoke check the Origin first", () => {
  const m = handlerMethods(path.join(root, "lib/server/share-api.ts"));
  for (const name of ["create", "update", "revoke"]) {
    assert.equal(m.get(name), true, `${name} must start with assertSameOrigin`);
  }
});

test("the share page reads only the snapshot, through the allowlisted lookup", () => {
  const src = readFileSync(path.join(root, "app/s/[token]/page.tsx"), "utf8");
  assert.match(src, /getSharedNotebook\(/);
  assert.doesNotMatch(src, /\.get\(|listShares|\bdoc\b\s*\)/);
});

test("account-api: delete checks the Origin first", () => {
  assert.equal(handlerMethods(path.join(root, "lib/server/account-api.ts")).get("remove"), true);
});

test("route handlers never read an owner id from the request", () => {
  const offenders: string[] = [];
  const files = [
    ...routes(path.join(root, "app/api")),
    path.join(root, "lib/server/doc-api.ts"),
    path.join(root, "lib/server/doc-routes.ts"),
    path.join(root, "lib/server/share-api.ts"),
    path.join(root, "lib/server/account-api.ts"),
  ];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    if (/searchParams\.get\(["'](owner|ownerId|owner_id|user|userId)["']\)|headers\.get\(["']x-(mq-)?(owner|user)/i.test(src)) {
      offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("vercel.json schedules the daily trash purge", () => {
  const cfg = JSON.parse(readFileSync(path.join(root, "vercel.json"), "utf8")) as {
    crons?: { path: string; schedule: string }[];
  };
  const purge = cfg.crons?.find((c) => c.path === "/api/cron/purge-trash");
  assert.ok(purge, "cron entry");
  // Hobby allows at most one run a day: minute and hour fixed, the rest "*".
  assert.match(purge.schedule, /^\d{1,2} \d{1,2} \* \* \*$/);
});
