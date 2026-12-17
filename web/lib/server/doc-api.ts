/**
 * The notebook and chat API (docs/design/accounts-postgres.md §4), one
 * implementation for both kinds. Route files under app/api/notebooks and
 * app/api/conversations are thin wrappers that pass the session and the
 * repository in, so tests/doc-api.test.ts can drive these handlers with
 * fakes.
 *
 * | Route                                   | Handler        |
 * |-----------------------------------------|----------------|
 * | GET    /api/<kind>[?trash=1]            | list           |
 * | GET    /api/<kind>/:id                  | get            |
 * | PUT    /api/<kind>/:id  If-Match / If-None-Match: * | put |
 * | DELETE /api/<kind>/:id  If-Match        | trash          |
 * | DELETE /api/<kind>/:id?forever=1        | deleteForever  |
 * | POST   /api/<kind>/:id/restore          | restore        |
 * | POST   /api/<kind>/import               | importDocs     |
 */
import { MAX_IMPORT_BATCH, type DocKind } from "./envelope";
import type { Repo, StoredDoc } from "./repo";
import { assertSameOrigin, etag, json, log, parseRevision, withDb, type OwnerSource } from "./http";

export interface DocApiDeps {
  owner: OwnerSource;
  repo: () => Repo;
}

const MAX_BODY_BYTES = 3 * 1024 * 1024; // above the 2 MB cap so the envelope check names the reason

function docBody(d: StoredDoc) {
  return {
    id: d.id,
    title: d.title,
    revision: d.revision,
    schemaVersion: d.schemaVersion,
    updatedAt: d.updatedAt,
    deletedAt: d.deletedAt,
    doc: d.doc,
  };
}

function singular(kind: DocKind): "notebook" | "conversation" {
  return kind === "notebooks" ? "notebook" : "conversation";
}

async function readBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const text = await req.text();
  return Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES ? null : text;
}

export function docHandlers(kind: DocKind, deps: DocApiDeps) {
  const what = singular(kind);

  return {
    async list(req: Request): Promise<Response> {
      return withDb(`${kind}.list`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const trash = new URL(req.url).searchParams.get("trash") === "1";
        const items = await deps.repo().list(who.ownerId, kind, { trash });
        return json(200, { items });
      });
    },

    async get(_req: Request, id: string): Promise<Response> {
      return withDb(`${kind}.get`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const d = await deps.repo().get(who.ownerId, kind, id);
        if (!d) return json(404, { reason: "not_found" });
        return json(200, docBody(d), { ETag: etag(d.revision) });
      });
    },

    async put(req: Request, id: string): Promise<Response> {
      const bad = assertSameOrigin(req, { body: true });
      if (bad) return bad;
      return withDb(`${kind}.put`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const create = req.headers.get("if-none-match")?.trim() === "*";
        const expect = create ? "create" : parseRevision(req.headers.get("if-match"));
        if (expect === null) return json(428, { reason: "precondition_required" });
        const body = await readBody(req);
        if (body === null) {
          log(`${what}_rejected`, { owner_id: who.ownerId, id, reason: "too_large" });
          return json(422, { reason: "too_large" });
        }
        const r = await deps.repo().put(who.ownerId, kind, id, body, expect);
        switch (r.status) {
          case "ok":
            return json(200, { revision: r.revision, noop: r.noop }, { ETag: etag(r.revision) });
          case "conflict":
            return json(409, { reason: "conflict", current: docBody(r.current) }, { ETag: etag(r.current.revision) });
          case "not_found":
            return json(404, { reason: "not_found" });
          case "rejected":
            log(`${what}_rejected`, {
              owner_id: who.ownerId,
              id,
              bytes: Buffer.byteLength(body, "utf8"),
              reason: r.reason,
            });
            return json(422, { reason: r.reason });
        }
      });
    },

    async remove(req: Request, id: string): Promise<Response> {
      const bad = assertSameOrigin(req);
      if (bad) return bad;
      return withDb(`${kind}.delete`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        if (new URL(req.url).searchParams.get("forever") === "1") {
          const deleted = await deps.repo().deleteForever(who.ownerId, kind, id);
          return json(200, { deleted });
        }
        const expect = parseRevision(req.headers.get("if-match"));
        if (expect === null) return json(428, { reason: "precondition_required" });
        const r = await deps.repo().trash(who.ownerId, kind, id, expect);
        if (r.status === "ok") return json(200, { revision: r.revision }, { ETag: etag(r.revision) });
        if (r.status === "conflict") return json(409, { reason: "conflict", current: docBody(r.current) });
        if (r.status === "not_found") return json(404, { reason: "not_found" });
        return json(422, { reason: r.reason });
      });
    },

    async restore(req: Request, id: string): Promise<Response> {
      const bad = assertSameOrigin(req);
      if (bad) return bad;
      return withDb(`${kind}.restore`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const r = await deps.repo().restore(who.ownerId, kind, id);
        if (r.status === "ok") return json(200, { revision: r.revision }, { ETag: etag(r.revision) });
        if (r.status === "not_found") return json(404, { reason: "not_found" });
        if (r.status === "conflict") return json(409, { reason: "conflict", current: docBody(r.current) });
        return json(422, { reason: r.reason });
      });
    },

    async importDocs(req: Request): Promise<Response> {
      const bad = assertSameOrigin(req, { body: true });
      if (bad) return bad;
      return withDb(`${kind}.import`, async () => {
        const who = await deps.owner();
        if (!who.ok) return who.response;
        const text = await readBody(req);
        if (text === null) return json(422, { reason: "too_large" });
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return json(422, { reason: "malformed" });
        }
        const items = (parsed as { items?: unknown })?.items;
        if (!Array.isArray(items)) return json(422, { reason: "malformed" });
        if (items.length > MAX_IMPORT_BATCH) return json(422, { reason: "batch_too_large" });
        const clean: { id: string; docJson: string }[] = [];
        for (const it of items) {
          const id = (it as { id?: unknown })?.id;
          const doc = (it as { doc?: unknown })?.doc;
          if (typeof id !== "string" || typeof doc !== "string") return json(422, { reason: "malformed" });
          clean.push({ id, docJson: doc });
        }
        const results = await deps.repo().importDocs(who.ownerId, kind, clean);
        for (const r of results) {
          if (r.result === "rejected") log(`${what}_rejected`, { owner_id: who.ownerId, id: r.id, reason: r.reason, via: "import" });
        }
        return json(200, { results });
      });
    },
  };
}

export type DocHandlers = ReturnType<typeof docHandlers>;
