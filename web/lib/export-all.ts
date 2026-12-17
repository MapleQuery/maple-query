/**
 * "Export all" on the account page (docs/design/accounts-postgres.md §6):
 * one JSON file of every notebook and chat, in the account and on this
 * device. Built in the browser from the account API, one document at a
 * time, so it isn't bound by a single response's size limit.
 *
 * Per kind: the account's live items, then the ones in its Trash; an
 * item this device has changes for (or that only this device has) is
 * exported as this device's copy. A failed request fails the whole
 * export: a file that silently lacks items would be worse than none.
 */
import type { SyncKind } from "./sync-state";

export interface ExportFile {
  kind: "maplequery-export";
  version: 1;
  exportedAt: string;
  notebooks: unknown[];
  conversations: unknown[];
  /** In the account's Trash (restorable for 30 days from deletion). */
  trash: { notebooks: unknown[]; conversations: unknown[] };
}

export interface LocalItem {
  id: string;
  doc: unknown;
  /** This device has changes the account doesn't, or the account doesn't have it at all. */
  unsynced: boolean;
}

export interface ExportDeps {
  /** GET a path of the account API; resolves to the parsed JSON, throws on any failure. */
  get: (path: string) => Promise<unknown>;
  local: (kind: SyncKind) => LocalItem[];
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}

type Listed = { items: { id: string }[] };

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

export async function exportAll(deps: ExportDeps, now: Date = new Date()): Promise<ExportFile> {
  const kinds: SyncKind[] = ["notebooks", "conversations"];
  const lists = await Promise.all(
    kinds.flatMap((k) => [deps.get(`/api/${k}`), deps.get(`/api/${k}?trash=1`)]) as Promise<Listed>[],
  );
  const total = lists.reduce((n, l) => n + l.items.length, 0);
  let done = 0;
  const file: ExportFile = {
    kind: "maplequery-export",
    version: 1,
    exportedAt: now.toISOString(),
    notebooks: [],
    conversations: [],
    trash: { notebooks: [], conversations: [] },
  };
  for (const [ki, kind] of kinds.entries()) {
    const local = new Map(deps.local(kind).map((x) => [x.id, x]));
    const fetchAll = (l: Listed) =>
      pool(l.items, deps.concurrency ?? 4, async ({ id }) => {
        const body = (await deps.get(`/api/${kind}/${encodeURIComponent(id)}`)) as { id: string; doc: unknown };
        deps.onProgress?.(++done, total);
        const mine = local.get(id);
        return mine?.unsynced ? mine.doc : body.doc;
      });
    const live = lists[ki * 2];
    const trashed = lists[ki * 2 + 1];
    file[kind] = await fetchAll(live);
    file.trash[kind] = await fetchAll(trashed);
    const inAccount = new Set([...live.items, ...trashed.items].map((x) => x.id));
    for (const x of local.values()) if (!inAccount.has(x.id)) file[kind].push(x.doc);
  }
  return file;
}
