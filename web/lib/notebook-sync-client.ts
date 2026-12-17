"use client";
/**
 * The page's one notebook sync engine (`lib/notebook-sync.ts`), wired to
 * the browser: `/api/me` for the account, localStorage for the copies,
 * every local save (`onLocalSave`) marking a notebook for sync, and a
 * flush when the page is hidden and when it loads.
 */
import { accountId } from "./account";
import { AUTH_CHANGED } from "./auth-client";
import { NotebookSync } from "./notebook-sync";
import { notebooks, onLocalSave } from "./storage";

/** Fired on `window` when sync added or removed notebooks on this device. */
export const NOTEBOOKS_CHANGED = "mq:notebooks-changed";

let engine: NotebookSync | null = null;

export function notebookSync(): NotebookSync {
  if (!engine) {
    engine = new NotebookSync({
      fetch: (input, init) => fetch(input, init),
      account: accountId,
      local: notebooks,
      onListChanged: () => window.dispatchEvent(new Event(NOTEBOOKS_CHANGED)),
    });
    if (typeof document === "undefined") return engine; // server render: no storage, no listeners
    onLocalSave((c, id, isNew) => {
      if (c === "notebooks") void engine?.changed(id, isNew);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void engine?.flush();
    });
    window.addEventListener(AUTH_CHANGED, () => void engine?.flush());
    // A push interrupted by the last page close goes out now.
    void engine.flush();
  }
  return engine;
}
