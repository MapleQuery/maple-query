/**
 * Notebook sync: `DocSync` (lib/doc-sync.ts) with the notebook policy.
 * Both changed → the page asks Keep mine / Use theirs / Keep both
 * (docs/design/accounts-postgres.md §4 "Conflicts").
 */
import { DocSync, type DocPolicy, type SyncDeps } from "./doc-sync";
import { migrateNotebook } from "./notebook-schema";
import type { StoredNotebook } from "./storage";

export { BACKOFF_MS, MAX_ATTEMPTS } from "./doc-sync";
export type { OpenOutcome, ServerCopy, ServerSummary, SyncStatus } from "./doc-sync";

/** Typing coalesces into one undo step over 1 s; this is about one request per pause. */
export const PUSH_DEBOUNCE_MS = 2000;

export const NOTEBOOK_POLICY: DocPolicy<StoredNotebook> = {
  kind: "notebooks",
  debounceMs: PUSH_DEBOUNCE_MS,
  migrate: (raw) => migrateNotebook(raw).notebook,
  copyTitle: (t) => `${t} (copy from this device)`,
};

export class NotebookSync extends DocSync<StoredNotebook> {
  constructor(deps: SyncDeps<StoredNotebook>) {
    super(NOTEBOOK_POLICY, deps);
  }
}
