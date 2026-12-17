/**
 * localStorage helpers with:
 *  - Namespaced keys (v1 schema)
 *  - Per-collection recency indexes (most recent first)
 *  - A soft cap of 50 entries per collection, and quota recovery, that
 *    never delete anything silently (quarantine over drop)
 *
 * What may be removed to make room: only an entry the signed-in account
 * already holds, unchanged since its last sync (`isEvictable`,
 * `lib/sync-state.ts`). It is fetched again when opened. Anything else
 * (every entry of a signed-out visitor, and unsynced edits) is kept:
 * over the cap the collection simply grows, and when the browser is
 * full the write fails. Both raise `STORAGE_PRESSURE`, and
 * `components/sync/storage-notice.tsx` asks the person to export and
 * remove the oldest ones.
 *
 * All reads are SSR-safe (return sensible defaults when window is undefined).
 */

import { clearSync, isEvictable } from "./sync-state";

const NS = "mq";
const V = "v1";
const MAX_ENTRIES = 50;

export interface IndexEntry {
  id: string;
  title: string;
  updatedAt: string;
}

type Collection = "conversations" | "notebooks";

function isBrowser(): boolean {
  return typeof window !== "undefined" && "localStorage" in window;
}

function indexKey(c: Collection): string {
  return `${NS}:${c}:${V}:index`;
}

function entryKey(c: Collection, id: string): string {
  return `${NS}:${c}:${V}:${id}`;
}

export function getIndex(c: Collection): IndexEntry[] {
  if (!isBrowser()) return [];
  try {
    const raw = window.localStorage.getItem(indexKey(c));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as IndexEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeIndex(c: Collection, entries: IndexEntry[]): void {
  if (!isBrowser()) return;
  window.localStorage.setItem(indexKey(c), JSON.stringify(entries));
}

export function loadEntry<T>(c: Collection, id: string): T | null {
  if (!isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(entryKey(c, id));
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Fired on `window` when a collection is over its cap or the browser is full. */
export const STORAGE_PRESSURE = "mq:storage-pressure";
export interface StoragePressureDetail {
  collection: Collection;
  reason: "over_cap" | "full";
}

function announcePressure(collection: Collection, reason: StoragePressureDetail["reason"]): void {
  try {
    window.dispatchEvent(new CustomEvent<StoragePressureDetail>(STORAGE_PRESSURE, { detail: { collection, reason } }));
  } catch {
    /* no window events (tests): the notice also checks on mount */
  }
}

/** Entries past the cap that could not be evicted, oldest last. */
export function overCap(c: Collection): IndexEntry[] {
  const idx = getIndex(c);
  return idx.length > MAX_ENTRIES ? idx.slice(MAX_ENTRIES) : [];
}

export const MAX_LOCAL_ENTRIES = MAX_ENTRIES;

/**
 * Persist an entry and refresh the index. If the write hits the quota,
 * evict the oldest entries the account already holds and retry; with
 * none left, fail the write and say so (`STORAGE_PRESSURE`).
 */
export function saveEntry<T extends { id: string; title: string; updatedAt: string }>(
  c: Collection,
  entry: T,
  opts: { keepPosition?: boolean } = {},
): boolean {
  if (!isBrowser()) return false;
  const payload = JSON.stringify(entry);
  const stored = attemptWrite(c, entry.id, payload);
  if (!stored) return false;

  const was = getIndex(c);
  const at = was.findIndex((e) => e.id === entry.id);
  const row = { id: entry.id, title: entry.title, updatedAt: entry.updatedAt };
  // A rewrite that is not an edit (a schema migration) keeps its place
  // in the recent list.
  if (opts.keepPosition && at !== -1) {
    writeIndex(c, was.map((e, i) => (i === at ? row : e)));
    return true;
  }
  let idx = was.filter((e) => e.id !== entry.id);
  idx.unshift(row);
  idx = enforceCap(c, idx);
  writeIndex(c, idx);
  return true;
}

function attemptWrite(c: Collection, id: string, payload: string): boolean {
  const key = entryKey(c, id);
  while (true) {
    try {
      window.localStorage.setItem(key, payload);
      return true;
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      const idx = getIndex(c);
      const victim = [...idx].reverse().find((e) => e.id !== id && isEvictable(c, e.id));
      if (!victim) {
        announcePressure(c, "full");
        return false;
      }
      evict(c, victim.id);
      writeIndex(c, idx.filter((e) => e.id !== victim.id));
    }
  }
}

function evict(c: Collection, id: string): void {
  window.localStorage.removeItem(entryKey(c, id));
  clearSync(c, id);
}

function enforceCap(c: Collection, idx: IndexEntry[]): IndexEntry[] {
  if (idx.length <= MAX_ENTRIES) return idx;
  let out = idx;
  for (const e of [...idx].reverse()) {
    if (out.length <= MAX_ENTRIES) break;
    if (!isEvictable(c, e.id)) continue;
    evict(c, e.id);
    out = out.filter((x) => x.id !== e.id);
  }
  if (out.length > MAX_ENTRIES) announcePressure(c, "over_cap");
  return out;
}

export function deleteEntry(c: Collection, id: string): void {
  if (!isBrowser()) return;
  window.localStorage.removeItem(entryKey(c, id));
  clearSync(c, id);
  writeIndex(
    c,
    getIndex(c).filter((e) => e.id !== id),
  );
}

function isQuotaError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "QuotaExceededError" ||
      err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      err.code === 22)
  );
}

/**
 * Called after every local edit is saved (`notebooks.save`), so the sync
 * engine (`lib/notebook-sync.ts`) can mark it for the account. Copies
 * written *from* the account use `saveFromAccount`, which doesn't call it.
 */
type LocalSaveListener = (c: Collection, id: string, isNew: boolean) => void;
let localSaveListener: LocalSaveListener | null = null;
export function onLocalSave(fn: LocalSaveListener | null): void {
  localSaveListener = fn;
}

// ---------------------------------------------------------------------------
// Typed façades per collection
// ---------------------------------------------------------------------------

import type { ChartOverrides } from "./chart";
import type { ResultDataset } from "./datasets";
import type { HistoryMessage, SuggestionT } from "./types";
import { migrateNotebook } from "./notebook-schema";

export interface EvidenceCard {
  id: string;
  kind: string;
  payload: unknown;
  createdAt: string;
}

export interface StoredConversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  history: HistoryMessage[];
  evidenceByTurnId: Record<string, EvidenceCard[]>;
  /** Server-built turn records, echoed back as `turn_records` on the
   * next request. Optional: pre-record conversations load unchanged. */
  turnRecords?: Record<string, unknown>[];
  /** The notebook this conversation's answers are being collected into.
   * Optional: set the first time an answer is sent to a notebook. */
  notebookId?: string;
}

export const conversations = {
  list: () => getIndex("conversations"),
  load: (id: string) => loadEntry<StoredConversation>("conversations", id),
  save: (c: StoredConversation) => {
    const isNew = !getIndex("conversations").some((e) => e.id === c.id);
    const ok = saveEntry("conversations", c);
    if (ok) localSaveListener?.("conversations", c.id, isNew);
    return ok;
  },
  /** A copy that came from the account: saved, not marked as a local edit. */
  saveFromAccount: (c: StoredConversation) => saveEntry("conversations", c),
  remove: (id: string) => deleteEntry("conversations", id),
};

/**
 * Fields every block carries, whatever its type.
 *
 * A notebook is two things at once: the workspace a question was worked
 * out in, and the document that comes out the other end. `hidden` is the
 * seam between them — the block stays in the editor, editable and
 * runnable, and is left out of the export. Research that led somewhere
 * should not have to be deleted to keep it out of the finished piece.
 */
interface StoredNotebookBlockBase {
  id: string;
  /** Kept out of the exported document. Optional: absent means exported,
   * so notebooks written before this existed export unchanged. */
  hidden?: boolean;
}

export interface StoredNotebookBlockProse extends StoredNotebookBlockBase {
  type: "prose";
  markdown: string;
}
/** A live table an answer read: a StatCan table or an open.canada.ca
 * DataStore resource. */
export interface StoredSource {
  tableId: string;
  title: string;
  url: string;
  /** "statcan" | "open.canada.ca". Optional: absent means StatCan, the
   * only live source when the field was added. */
  source?: string;
}

export interface StoredNotebookBlockQuery extends StoredNotebookBlockBase {
  type: "query";
  question: string;
  conversationId: string;
  state: "idle" | "running" | "done" | "error";
  /** Datasets this block is scoped to, pinned at insert time.
   *
   * Pinned to the *block* rather than chained through a parent's
   * conversation history, because blocks are reorderable and deletable
   * and a parent→child link breaks silently the moment one is dragged
   * or removed. A block that carries its own scope stays independently
   * re-runnable, which is the property that makes a notebook a notebook
   * rather than a transcript.
   *
   * Optional: pre-scope notebooks load unchanged. */
  scopePackageIds?: string[];
  /** Offers from the last run; drives the follow-up affordance.
   * Optional for the same reason. */
  suggestions?: SuggestionT[];
  /** Superseded by a chart *block*. Read once on load and converted;
   * see `migrateInlineCharts`. Never written. `hidden` here meant "chart
   * dismissed", which is not what `hidden` means on a block. */
  chart?: ChartOverrides & { hidden?: boolean };
  result?: {
    assistantText: string;
    sql: string;
    rows: Record<string, unknown>[];
    packageIds: string[];
    /** package_id → title, captured from the run that produced this
     * result. Held with the block so a saved notebook still reads as
     * names after the shared title cache is cleared. Optional: blocks
     * saved before it existed fall back to the id. */
    packageTitles?: Record<string, string>;
    /** Live StatCan tables read for this result. Optional: older blocks
     * cite warehouse datasets only. */
    sources?: StoredSource[];
    /** Every structured result the answer used — each live source
     * frame and SQL result, with its citation and coverage — so a chart
     * can draw any of them, not only the last. Optional: blocks saved
     * before it existed chart `rows`. See `lib/datasets.ts`. */
    datasets?: ResultDataset[];
  };
  errorMessage?: string;
  /** Run as soon as it mounts, then chart what came back. Set by the
   * notebook's ask bar; cleared when the run starts. */
  autoRun?: boolean;
  /** The answer as edited by hand in the notebook. `result.assistantText`
   * stays as the agent returned it: sources, charts and the "Edited"
   * mark are worked out against it. Absent: not edited. See
   * `lib/answer-edit.ts`. */
  editedText?: string;
  /** Paragraphs, lists or tables of the answer kept out of the export,
   * by their Markdown (trimmed). Not an edit: the text is unchanged.
   * Absent: every part exports. See `lib/answer-edit.ts`. */
  hiddenChunks?: string[];
  /** Which answer this is, counting re-runs (absent: 1). */
  answerNo?: number;
  /** Earlier (or later) answers to this block, kept when it is re-run or
   * another version is shown. Absent: never re-run. */
  versions?: StoredAnswerVersion[];
  /** A re-run of an answer that is already on screen. It runs beside the
   * answer rather than over it; see `startRerun` in `lib/answer-edit.ts`.
   * Absent: no re-run pending. */
  rerun?: StoredRerun;
  /** What the last re-run did, said in the block until dismissed.
   * Absent: nothing to say. */
  rerunNotice?: StoredRerunNotice;
  /** Only in a share link's snapshot (`lib/share.ts`): the answer there is
   * already the exported text and its sources are already the cited ones;
   * `edited` keeps the "Edited" mark without the original text. */
  shared?: { edited: boolean };
}

/** A re-run in progress, or its answer waiting to be compared and
 * accepted (when the answer on screen has edits). */
export interface StoredRerun {
  /** Which run this is: a late reply from an undone run must not land. */
  id: string;
  question: string;
  state: "running" | "done" | "error";
  result?: NonNullable<StoredNotebookBlockQuery["result"]>;
  errorMessage?: string;
}

/** `new`: the re-run's answer replaced an unedited one, kept as answer
 * `previous`. `same`: the re-run came back word for word the same, so
 * nothing was added. */
export type StoredRerunNotice = { kind: "new"; previous: number } | { kind: "same" };

/** One answer to a question block, kept aside by a re-run. */
export interface StoredAnswerVersion {
  n: number;
  question: string;
  result: NonNullable<StoredNotebookBlockQuery["result"]>;
  editedText?: string;
  hiddenChunks?: string[];
}
/**
 * A chart of some query block's result.
 *
 * It holds a *reference*, not a copy of the rows. A snapshot would be
 * reorder- and delete-proof, but it would also go stale the moment its
 * query is re-run — a chart showing last run's numbers directly above a
 * table showing this run's is wrong in the way that is hardest to catch,
 * because nothing on screen looks broken. Reading the source's rows live
 * means the chart is always consistent with the table it sits near, and
 * the one failure a reference has (its source deleted) is loud and
 * repairable: the block says so and offers the other queries.
 */
export interface StoredNotebookBlockChart extends StoredNotebookBlockBase {
  type: "chart";
  /** The query block whose result this charts. */
  sourceBlockId: string;
  /** Overrides only, never a resolved spec: absent means "whatever the
   * rows infer", so a re-run against different columns re-infers rather
   * than pointing at a column that no longer exists. */
  overrides?: ChartOverrides;
  /** Which of the source's datasets to draw (`ResultDataset.id`).
   * Optional: absent means the source's primary `rows`. */
  datasetId?: string;
  /** The answer table (`answer:<n>`'s n) an auto chart was planned
   * from, so "Chart this table" finds it rather than adding a copy. */
  answerTable?: number;
  /** Moved on its own, not with its question's section (`lib/sections.ts`).
   * Absent: a chart straight after its question moves with it. */
  detached?: boolean;
}

export type StoredNotebookBlock =
  | StoredNotebookBlockProse
  | StoredNotebookBlockQuery
  | StoredNotebookBlockChart;

/**
 * One notebook: the document the accounts work stores as one jsonb
 * value (`docs/design/accounts-postgres.md`). Everything in it is plain
 * JSON. Older shapes are brought up to date by `migrateNotebook`
 * (`lib/notebook-schema.ts`) whenever one is read.
 */
export interface StoredNotebook {
  /** The shape this document was written in. Absent: version 1, the
   * shape before the field existed. See `NOTEBOOK_SCHEMA_VERSION`. */
  schemaVersion?: number;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  blocks: StoredNotebookBlock[];
  /** The conversation this notebook was started from, for the link back.
   * Optional: notebooks made from scratch have none. */
  source?: { conversationId: string; title: string };
}

export const notebooks = {
  list: () => getIndex("notebooks"),
  /** The notebook in the current shape (migrated on read; see
   * `loadStored` for whether that changed anything). */
  load: (id: string): StoredNotebook | null => {
    const raw = loadEntry<unknown>("notebooks", id);
    return raw ? migrateNotebook(raw).notebook : null;
  },
  /** As `load`, and whether the stored copy was in an older shape. */
  loadStored: (id: string): { notebook: StoredNotebook; migrated: boolean } | null => {
    const raw = loadEntry<unknown>("notebooks", id);
    if (!raw) return null;
    const r = migrateNotebook(raw);
    return { notebook: r.notebook, migrated: r.changed };
  },
  save: (n: StoredNotebook) => {
    const isNew = !getIndex("notebooks").some((e) => e.id === n.id);
    const ok = saveEntry("notebooks", n);
    if (ok) localSaveListener?.("notebooks", n.id, isNew);
    return ok;
  },
  /** A copy that came from the account: saved, not marked as a local edit. */
  saveFromAccount: (n: StoredNotebook) => saveEntry("notebooks", n),
  /** Write back a migrated notebook: not an edit, so its place in the
   * recent list and its "last edited" stay. */
  saveMigrated: (n: StoredNotebook) => saveEntry("notebooks", n, { keepPosition: true }),
  /** Bring every stored notebook to the current shape, so the list of
   * notebooks shows cleaned titles before each one is opened. Safe to
   * run any number of times: a current notebook is not rewritten. */
  migrateAll: (): number => {
    let n = 0;
    for (const e of getIndex("notebooks")) {
      const raw = loadEntry<unknown>("notebooks", e.id);
      if (!raw) continue;
      const r = migrateNotebook(raw);
      if (r.changed && saveEntry("notebooks", r.notebook, { keepPosition: true })) n += 1;
    }
    return n;
  },
  remove: (id: string) => deleteEntry("notebooks", id),
  /** The localStorage key a notebook is saved under, for the `storage`
   * event another tab's save fires. */
  storageKey: (id: string) => entryKey("notebooks", id),
};
