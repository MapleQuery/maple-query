/**
 * The document API wired to the real session and database. Route files
 * call `docRoutes(kind)`; the logic and its tests live in doc-api.ts.
 */
import { docHandlers, type DocHandlers } from "./doc-api";
import type { DocKind } from "./envelope";
import { appRepo, requireUser } from "./session";

const cache = new Map<DocKind, DocHandlers>();

export function docRoutes(kind: DocKind): DocHandlers {
  let h = cache.get(kind);
  if (!h) {
    h = docHandlers(kind, { owner: requireUser, repo: appRepo });
    cache.set(kind, h);
  }
  return h;
}

export type IdParams = { params: Promise<{ id: string }> };
