/**
 * Undo history for a notebook that outlives the page, and the guard that
 * keeps two tabs from overwriting each other.
 *
 * History is whole-notebook snapshots (the one model that is obviously
 * right for every kind of edit). It lives in sessionStorage, per
 * notebook, so it survives navigating away and reloading in the same
 * tab, and is gone when the tab closes. Snapshots share almost all their
 * blocks, so they are stored as a pool of distinct blocks plus, per
 * snapshot, the list of pool entries it is made of.
 *
 * A saved history is only trusted when it ends at the notebook as it is
 * saved now (`present`): if anything else changed the notebook since
 * (another tab), undoing would put back a state that never followed the
 * current one, so the history is dropped instead.
 *
 * Pure functions over a minimal Storage shape, so they test without a
 * browser.
 */

import type { StoredNotebook } from "./storage";

/** Undo steps kept per notebook. */
export const HISTORY_LIMIT = 50;

export interface History {
  past: StoredNotebook[];
  future: StoredNotebook[];
}

export const EMPTY_HISTORY: History = { past: [], future: [] };

/** The part of `Storage` this needs. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function historyKey(notebookId: string): string {
  return `mq:notebook-history:v1:${notebookId}`;
}

/** `prev` becomes the newest undo step; a new step clears redo. */
export function pushStep(h: History, prev: StoredNotebook, limit = HISTORY_LIMIT): History {
  return { past: [...h.past, prev].slice(-limit), future: [] };
}

/** Same document: what undo would put back is what is on screen. */
export function sameDocument(a: StoredNotebook, b: StoredNotebook): boolean {
  return a.title === b.title && JSON.stringify(a.blocks) === JSON.stringify(b.blocks);
}

/** The steps below the top that would change nothing are skipped: a
 * re-run that came back the same, its note then dismissed, leaves a
 * step whose undo would appear to do nothing. */
function dropSame(stack: StoredNotebook[], current: StoredNotebook): StoredNotebook[] {
  let end = stack.length;
  while (end > 0 && sameDocument(stack[end - 1], current)) end -= 1;
  return end === stack.length ? stack : stack.slice(0, end);
}

/** Undo: the newest step, with `current` moved to redo. Null: nothing to undo. */
export function undoStep(h: History, current: StoredNotebook): { history: History; to: StoredNotebook } | null {
  const past = dropSame(h.past, current);
  const to = past[past.length - 1];
  if (!to) return null;
  return { history: { past: past.slice(0, -1), future: [...h.future, current] }, to };
}

export function redoStep(h: History, current: StoredNotebook): { history: History; to: StoredNotebook } | null {
  const future = dropSame(h.future, current);
  const to = future[future.length - 1];
  if (!to) return null;
  return { history: { past: [...h.past, current], future: future.slice(0, -1) }, to };
}

interface EncodedSnapshot {
  meta: Omit<StoredNotebook, "blocks">;
  blocks: number[];
}

interface Encoded {
  v: 1;
  /** `updatedAt` of the notebook this history leads up to. */
  present: string;
  pool: string[];
  past: EncodedSnapshot[];
  future: EncodedSnapshot[];
}

export function encodeHistory(h: History, present: StoredNotebook): string {
  const pool: string[] = [];
  const seen = new Map<string, number>();
  const enc = (nb: StoredNotebook): EncodedSnapshot => {
    const { blocks, ...meta } = nb;
    return {
      meta,
      blocks: blocks.map((b) => {
        const json = JSON.stringify(b);
        let i = seen.get(json);
        if (i === undefined) {
          i = pool.length;
          pool.push(json);
          seen.set(json, i);
        }
        return i;
      }),
    };
  };
  const out: Encoded = { v: 1, present: present.updatedAt, pool, past: h.past.map(enc), future: h.future.map(enc) };
  return JSON.stringify(out);
}

/** The history saved for `present`, or empty when there is none or it
 * no longer leads to `present`. */
export function decodeHistory(raw: string | null, present: StoredNotebook): History {
  if (!raw) return EMPTY_HISTORY;
  try {
    const e = JSON.parse(raw) as Encoded;
    if (e.v !== 1 || e.present !== present.updatedAt) return EMPTY_HISTORY;
    const blocks = e.pool.map((s) => JSON.parse(s));
    const dec = (s: EncodedSnapshot): StoredNotebook => ({ ...s.meta, blocks: s.blocks.map((i) => blocks[i]) });
    return { past: e.past.map(dec), future: e.future.map(dec) };
  } catch {
    return EMPTY_HISTORY;
  }
}

export function loadHistory(store: KeyValueStore | null, notebookId: string, present: StoredNotebook): History {
  if (!store) return EMPTY_HISTORY;
  try {
    return decodeHistory(store.getItem(historyKey(notebookId)), present);
  } catch {
    return EMPTY_HISTORY;
  }
}

/**
 * Write the history. When it does not fit, the oldest steps go first,
 * then redo; with nothing left the key is removed. Returns the number
 * of undo steps kept.
 */
export function saveHistory(store: KeyValueStore | null, notebookId: string, h: History, present: StoredNotebook): number {
  if (!store) return 0;
  const key = historyKey(notebookId);
  let cur = h;
  for (;;) {
    if (cur.past.length === 0 && cur.future.length === 0) {
      try {
        store.removeItem(key);
      } catch {
        /* nothing stored, nothing to remove */
      }
      return 0;
    }
    try {
      store.setItem(key, encodeHistory(cur, present));
      return cur.past.length;
    } catch {
      // Quota: halve the undo steps (oldest first), then drop redo.
      cur =
        cur.past.length > 0
          ? { past: cur.past.slice(Math.ceil(cur.past.length / 2)), future: cur.future }
          : { past: [], future: [] };
    }
  }
}

/**
 * True when saving now would overwrite a newer save from another tab:
 * the notebook in storage is not the one this tab last loaded or wrote
 * (`null`: this tab has never seen it saved).
 */
export function isStaleWrite(baseUpdatedAt: string | null, stored: Pick<StoredNotebook, "updatedAt"> | null): boolean {
  if (!stored) return false;
  return stored.updatedAt !== baseUpdatedAt;
}
