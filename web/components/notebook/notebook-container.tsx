"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  GripVertical,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  Sparkles,
  Code2,
  Link2,
  Trash2,
  Undo2,
  Unlink,
  X,
} from "lucide-react";
import {
  conversations,
  notebooks,
  type StoredNotebook,
  type StoredNotebookBlock,
  type StoredNotebookBlockProse,
  type StoredNotebookBlockQuery,
  type StoredSource,
} from "@/lib/storage";
import {
  blocksFromTurn,
  chartBlocksFor,
  citedPackageIds,
  pivotSourceRows,
  turnsFromConversation,
} from "@/lib/turn-to-block";
import { datasetsFromFrames, type SourceFrame, type SqlFrame } from "@/lib/datasets";
import { MarkdownLink } from "@/components/evidence/markdown-link";
import { streamChat } from "@/lib/sse";
import { EMPTY_RESULT_ROWS, mergeRowsFrame, seedPreviewRows } from "@/lib/result-rows";
import { getCachedDatasetTitles, rememberDatasetTitles, useDatasetTitles } from "@/lib/dataset-titles";
import { cn, truncate, uuid } from "@/lib/utils";
import { SqlBlock } from "@/components/evidence/sql-block";
import { RowsTable } from "@/components/evidence/rows-table";
import { DatasetChip } from "@/components/evidence/dataset-chip";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { exportNotebookAsMarkdown, markdownCharts } from "./export";
import { exportNotebookAsDocx } from "./export-docx";
import { exportNotebookAsPdf } from "./export-pdf";
import { buildReport, documentTitle } from "@/lib/report";
import { ExportMenu } from "./export-menu";
import { ProseToolbar } from "./prose-toolbar";
import {
  proseComponents,
  proseRehypePlugins,
  proseRemarkPlugins,
  type EditResult,
  type Selection,
} from "@/lib/prose";
import { ChartBlock, ChartIcon } from "./chart-block";
import {
  chartDataset,
  chartOfAnswerTable,
  chartableSources,
  hiddenBlockCount,
  notebookTables,
  type NotebookTable,
} from "@/lib/notebook";
import { defaultChartOverrides } from "@/lib/chart-plan";
import { answerTableDataset, parseMarkdownTables } from "@/lib/answer-tables";
import { NOTEBOOK_FIRST } from "@/lib/workspace";
import { downloadBlob, downloadChartPng } from "./download";
import { citedSources, sourceCitation } from "@/lib/turn-to-block";
import {
  acceptProposal,
  answerText,
  beginRerun,
  clearRerunNotice,
  countAnswerEdits,
  dismissRerun,
  failRerun,
  finishRerun,
  INTERRUPTED_MESSAGE,
  isAnswerEdited,
  originalAnswerText,
  readableRunError,
  restoreOriginalAnswer,
  settleInterruptedRuns,
  showAnswerVersion,
  startRerun,
  versionInfo,
  withAnswerText,
  type AnswerResult,
  type RerunOutcome,
} from "@/lib/answer-edit";
import {
  EMPTY_HISTORY,
  isStaleWrite,
  loadHistory,
  pushStep,
  redoStep,
  saveHistory,
  undoStep,
  type History,
} from "@/lib/notebook-history";
import { EditableAnswer, useCoarsePointer } from "./editable-answer";
import { RichEditable } from "./rich-editable";
import { FormatBar } from "./format-bar";
import {
  hiddenChunkCount,
  remapHidden,
  removeAnswerChunk,
  toggleChunkHidden,
} from "@/lib/answer-edit";
import { notebookTitleFor, titleFromQuestion, titleRepeatsQuestion } from "@/lib/titles";
import { NOTEBOOK_SCHEMA_VERSION } from "@/lib/notebook-schema";
import { NOTEBOOKS_CHANGED, notebookSync } from "@/lib/sync-client";
import type { ServerSummary } from "@/lib/notebook-sync";
import { SyncConflictBanner, SyncStatusLine } from "@/components/sync/sync-status";
import { TrashList } from "@/components/sync/trash-list";
import { ShareMenu } from "@/components/share/share-menu";
import {
  attachChart,
  detachChart,
  duplicateUnit,
  moveUnit,
  moveUnitTo,
  removeUnit,
  toggleUnitHidden,
  units,
} from "@/lib/sections";

export interface NotebookContainerProps {
  notebookId: string;
}

export type BlockKind = "prose" | "query" | "chart";

/** How a change enters the undo history. */
export interface CommitOptions {
  /** Not undoable: streaming progress, a run's result. */
  history?: false;
  /** Successive changes with the same key within a second are one undo
   * step — typing a sentence is one step, not forty. */
  coalesce?: string;
}

type UpdateBlock = (
  id: string,
  mutator: (b: StoredNotebookBlock) => StoredNotebookBlock,
  opts?: CommitOptions,
) => void;

/** Set while undo or redo is being applied: blocks that mount then
 * (a removed block coming back) must not open an editor or take focus. */
const RestoringContext = React.createContext<React.RefObject<boolean>>({ current: false });

/** Set once the page is going away: a run's stream dies with it, and the
 * network error that follows is not the run's error. The run is left as
 * "running" in storage and shown as interrupted on the next load. */
let pageUnloading = false;
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    pageUnloading = true;
  });
  window.addEventListener("beforeunload", () => {
    pageUnloading = true;
  });
  window.addEventListener("pageshow", () => {
    pageUnloading = false;
  });
}

/** Remembered once the reader has edited an answer: the hint goes. */
const EDIT_HINT_KEY = "mq:hint:answer-edit:v1";

function session(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * A blank block of `kind`, or null when one cannot exist yet. A chart
 * binds to the nearest question above the insertion point that has
 * data; with none, the menu does not offer it.
 */
function newBlock(kind: BlockKind, blocks: StoredNotebookBlock[], atIndex: number): StoredNotebookBlock | null {
  if (kind === "prose") return { type: "prose", id: uuid(), markdown: "" };
  if (kind === "query") {
    return { type: "query", id: uuid(), question: "", conversationId: uuid(), state: "idle" };
  }
  const sources = chartableSources(blocks);
  if (sources.length === 0) return null;
  const above = [...sources].reverse().find((s) => blocks.findIndex((b) => b.id === s.id) < atIndex);
  return { type: "chart", id: uuid(), sourceBlockId: (above ?? sources[sources.length - 1]).id };
}

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

function fieldValue(el: HTMLElement): string {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.innerHTML;
}

/** Each field's value when it took focus: a field typed in since has
 * its own undo; one not typed in leaves ⌘Z to the notebook. */
const valueAtFocus = new WeakMap<HTMLElement, string>();

export function NotebookContainer({ notebookId }: NotebookContainerProps) {
  const router = useRouter();
  const toast = useToast();
  const [nb, setNb] = React.useState<StoredNotebook | null>(null);
  const nbRef = React.useRef<StoredNotebook | null>(null);
  const [index, setIndex] = React.useState(notebooks.list());
  const [titleEditing, setTitleEditing] = React.useState(false);
  const [titleDraft, setTitleDraft] = React.useState("");
  /** A notebook URL this browser has no notebook for. */
  const [missing, setMissing] = React.useState(false);
  /** Signed in: whether the account was asked about this notebook yet, and what it said. */
  const [remote, setRemote] = React.useState<"checking" | "done" | "trashed">("checking");
  /** The account's notebooks this device hasn't got (signed in). */
  const [accountOnly, setAccountOnly] = React.useState<ServerSummary[]>([]);
  /** Another tab saved this notebook after this one loaded it. */
  const [stale, setStale] = React.useState(false);
  const staleRef = React.useRef(false);
  /** `updatedAt` of the save this tab last loaded or wrote. */
  const baseRef = React.useRef<string | null>(null);

  // Undo: snapshots of the whole notebook, kept in sessionStorage per
  // notebook (`lib/notebook-history.ts`) so navigating away or reloading
  // does not lose them.
  const hist = React.useRef<History>(EMPTY_HISTORY);
  const lastCoalesce = React.useRef<{ key: string; at: number } | null>(null);
  const [history, setHistory] = React.useState({ canUndo: false, canRedo: false });
  const restoring = React.useRef(false);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [flashId, setFlashId] = React.useState<string | null>(null);
  /** Select a block, scroll it into view and flash it once: "Open in
   * notebook" (`?focus=`) and "Chart this table" on a table already
   * charted both land this way. */
  const revealBlock = React.useCallback((id: string) => {
    setSelectedId(id);
    setFlashId(null);
    requestAnimationFrame(() => {
      setFlashId(id);
      document.getElementById(`block-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    window.setTimeout(() => setFlashId((cur) => (cur === id ? null : cur)), 1800);
  }, []);
  const [hintSeen, setHintSeen] = React.useState(true);
  /** The chart just added by hand: it opens with its editor. */
  const [justAddedChart, setJustAddedChart] = React.useState<string | null>(null);
  const coarse = useCoarsePointer();

  const syncHistoryState = () =>
    setHistory({ canUndo: hist.current.past.length > 0, canRedo: hist.current.future.length > 0 });

  // History is written a moment after the last change (typing commits
  // often), and at once when the page goes away.
  const saveTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushHistory = React.useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const cur = nbRef.current;
    if (cur && !staleRef.current) saveHistory(session(), cur.id, hist.current, cur);
  }, []);
  const scheduleHistorySave = React.useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushHistory, 300);
  }, [flushHistory]);
  React.useEffect(() => {
    window.addEventListener("pagehide", flushHistory);
    return () => {
      window.removeEventListener("pagehide", flushHistory);
      flushHistory();
    };
  }, [flushHistory, notebookId]);

  const load = React.useCallback(() => {
    const loaded = notebooks.loadStored(notebookId);
    const stored = loaded?.notebook ?? null;
    // An older stored shape is brought up to date on read
    // (`migrateNotebook`, `lib/notebook-schema.ts`) and written back
    // once, without touching "last edited" or the recent list's order.
    if (loaded?.migrated) notebooks.saveMigrated(loaded.notebook);
    setIndex(notebooks.list());
    staleRef.current = false;
    setStale(false);
    setSelectedId(null);
    const params = new URLSearchParams(window.location.search);
    let next: StoredNotebook;
    if (stored) {
      const migrated = stored;
      baseRef.current = migrated.updatedAt;
      hist.current = loadHistory(session(), notebookId, migrated);
      next = settleInterruptedRuns(migrated);
      setMissing(false);
    } else if (params.has("new")) {
      const now = new Date().toISOString();
      baseRef.current = null;
      hist.current = EMPTY_HISTORY;
      next = { schemaVersion: NOTEBOOK_SCHEMA_VERSION, id: notebookId, title: "Untitled notebook", createdAt: now, updatedAt: now, blocks: [] };
      setMissing(false);
    } else {
      // Notebooks live in this browser's storage: a link to one made
      // elsewhere opens nothing. Say so instead of a blank notebook.
      nbRef.current = null;
      setNb(null);
      setMissing(true);
      return;
    }
    nbRef.current = next;
    setNb(next);
    syncHistoryState();
    // "Open in notebook" lands here with the block it added: scroll to
    // it and flash it once.
    const focus = params.get("focus");
    if (focus && next.blocks.some((b) => b.id === focus)) {
      revealBlock(focus);
      params.delete("focus");
      const q = params.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${q ? `?${q}` : ""}`);
    }
  }, [notebookId, revealBlock]);

  React.useEffect(() => {
    // Notebooks live in localStorage, which only exists after mount.
    notebooks.migrateAll();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    try {
      setHintSeen(window.localStorage.getItem(EDIT_HINT_KEY) === "1");
    } catch {
      setHintSeen(true);
    }
  }, [load]);

  // Signed in: bring this notebook in line with the account's copy
  // (lib/notebook-sync.ts `open`): fetch it if this device hasn't got
  // it, take a newer copy if there are no local edits, or raise the
  // conflict banner. Signed out, this resolves at once with no request.
  React.useEffect(() => {
    let live = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new notebook id: ask again
    setRemote("checking");
    void notebookSync()
      .open(notebookId)
      .then((o) => {
        if (!live) return;
        if (o === "replaced" || o === "fetched") load();
        setRemote(o === "trashed" ? "trashed" : "done");
      });
    return () => {
      live = false;
    };
  }, [notebookId, load]);

  // The notebook list: this device's, plus the account's that aren't here
  // yet. Copies trashed on another device leave (unless edited here).
  React.useEffect(() => {
    let live = true;
    const refresh = () =>
      void notebookSync()
        .reconcile()
        .then((missing) => {
          if (!live) return;
          setAccountOnly(missing);
          setIndex(notebooks.list());
        });
    refresh();
    window.addEventListener(NOTEBOOKS_CHANGED, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener(NOTEBOOKS_CHANGED, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  // Another tab saving this notebook: this one is out of date, and must
  // not write over the newer save.
  React.useEffect(() => {
    const key = notebooks.storageKey(notebookId);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key || !e.newValue) return;
      try {
        const theirs = JSON.parse(e.newValue) as StoredNotebook;
        if (isStaleWrite(baseRef.current, theirs)) {
          staleRef.current = true;
          setStale(true);
        }
      } catch {
        /* unreadable: the next save's check decides */
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [notebookId]);

  const commit = React.useCallback(
    (next: StoredNotebook, opts: CommitOptions = {}) => {
      if (staleRef.current) return;
      const prev = nbRef.current;
      // A change that changes nothing is not saved and is not an undo
      // step (an undo that appears to do nothing reads as broken).
      if (
        prev &&
        prev.title === next.title &&
        prev.source === next.source &&
        prev.blocks.length === next.blocks.length &&
        prev.blocks.every((b, i) => b === next.blocks[i])
      ) {
        return;
      }
      // The check that never lets an out-of-date tab overwrite a newer
      // save, even before the other tab's storage event arrives.
      if (isStaleWrite(baseRef.current, notebooks.load(next.id))) {
        staleRef.current = true;
        setStale(true);
        return;
      }
      if (prev && opts.history !== false) {
        const now = Date.now();
        const same =
          opts.coalesce && lastCoalesce.current?.key === opts.coalesce && now - lastCoalesce.current.at < 1000;
        if (!same) hist.current = pushStep(hist.current, prev);
        lastCoalesce.current = opts.coalesce ? { key: opts.coalesce, at: now } : null;
      }
      const stamped = { ...next, updatedAt: new Date().toISOString() };
      nbRef.current = stamped;
      setNb(stamped);
      if (notebooks.save(stamped)) baseRef.current = stamped.updatedAt;
      setIndex(notebooks.list());
      syncHistoryState();
      scheduleHistorySave();
    },
    [scheduleHistorySave],
  );

  const travel = React.useCallback(
    (step: typeof undoStep) => {
      const cur = nbRef.current;
      if (!cur || staleRef.current) return;
      const moved = step(hist.current, cur);
      if (!moved) return;
      hist.current = moved.history;
      lastCoalesce.current = null;
      // Whatever mounts while this applies (a block coming back) stays
      // closed: undo must not open editors or move focus.
      restoring.current = true;
      setJustAddedChart(null);
      commit(moved.to, { history: false });
      setTimeout(() => {
        restoring.current = false;
      }, 0);
    },
    [commit],
  );
  const undo = React.useCallback(() => travel(undoStep), [travel]);
  const redo = React.useCallback(() => travel(redoStep), [travel]);

  /** A toast whose Undo button undoes the change just made, and only
   * that: if anything was changed after it, it says so instead. */
  const undoToast = React.useCallback(
    (text: string) => {
      const top = hist.current.past[hist.current.past.length - 1];
      toast.show(text, "info", {
        label: "Undo",
        onClick: () => {
          if (hist.current.past[hist.current.past.length - 1] === top) undo();
          else toast.show("Changes came after this one. Use Undo at the top of the notebook.", "info");
        },
      });
    },
    [toast, undo],
  );

  // ⌘Z / ⇧⌘Z (Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y elsewhere). Inside a text
  // field that has been typed in, the field's own undo comes first;
  // otherwise the notebook's, so redo keeps working once focus lands in
  // a field.
  React.useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      if (isEditable(e.target)) valueAtFocus.set(e.target as HTMLElement, fieldValue(e.target as HTMLElement));
    };
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      const isRedo = (k === "z" && e.shiftKey) || (k === "y" && e.ctrlKey && !e.metaKey);
      if (k !== "z" && !isRedo) return;
      if (isEditable(e.target)) {
        const el = e.target as HTMLElement;
        const before = valueAtFocus.get(el);
        if (before === undefined || before !== fieldValue(el)) return;
      }
      e.preventDefault();
      if (isRedo) redo();
      else undo();
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKey);
    };
  }, [undo, redo]);

  // Selection: a click or tap outside every block clears it.
  React.useEffect(() => {
    if (!selectedId) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest?.("[data-notebook-block]") && !t?.closest?.("[role=status]") && !t?.closest?.("[data-format-bar]")) setSelectedId(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [selectedId]);

  const markEdited = React.useCallback(() => {
    if (hintSeen) return;
    setHintSeen(true);
    try {
      window.localStorage.setItem(EDIT_HINT_KEY, "1");
    } catch {
      /* the hint shows again next time; harmless */
    }
  }, [hintSeen]);

  const updateBlock: UpdateBlock = React.useCallback(
    (blockId, mutator, opts) => {
      const prev = nbRef.current;
      if (!prev) return;
      commit({ ...prev, blocks: prev.blocks.map((b) => (b.id === blockId ? mutator(b) : b)) }, opts);
    },
    [commit],
  );

  const setBlocks = (blocks: StoredNotebookBlock[], opts?: CommitOptions) => {
    const prev = nbRef.current;
    if (prev) commit({ ...prev, blocks }, opts);
  };

  const addBlock = (kind: BlockKind, atIndex?: number) => {
    const cur = nbRef.current;
    if (!cur) return;
    const idx = atIndex ?? cur.blocks.length;
    const block = newBlock(kind, cur.blocks, idx);
    if (!block) return;
    const blocks = [...cur.blocks];
    blocks.splice(idx, 0, block);
    setBlocks(blocks);
  };

  /** Ask from the notebook: a question block that runs at once and
   * charts what comes back. */
  const ask = (question: string) => {
    const cur = nbRef.current;
    if (!cur || !question.trim()) return;
    const block: StoredNotebookBlockQuery = {
      type: "query",
      id: uuid(),
      question: question.trim(),
      conversationId: uuid(),
      state: "idle",
      autoRun: true,
    };
    const title =
      cur.blocks.length === 0 && cur.title === "Untitled notebook" ? titleFromQuestion(question.trim()) : cur.title;
    commit({ ...cur, title, blocks: [...cur.blocks, block] });
    requestAnimationFrame(() =>
      document.getElementById(`block-${block.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  };

  /** After a run: chart its data, unless a chart of it already exists. */
  const onRunFinished = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const idx = cur.blocks.findIndex((b) => b.id === blockId);
    const block = cur.blocks[idx];
    if (!block || block.type !== "query") return;
    if (cur.blocks.some((b) => b.type === "chart" && b.sourceBlockId === blockId)) return;
    const charts = chartBlocksFor(block);
    if (charts.length === 0) return;
    const blocks = [...cur.blocks];
    blocks.splice(idx + 1, 0, ...charts);
    setBlocks(blocks, { history: false });
  };


  /**
   * A new chart of one table, already drawn with the best default, with
   * its editor open. Lands at `atIndex` (the insert row), or after the
   * charts already under its question.
   */
  const addChart = (sourceBlockId: string, datasetId?: string, atIndex?: number) => {
    const cur = nbRef.current;
    if (!cur) return;
    const src = cur.blocks.findIndex((b) => b.id === sourceBlockId);
    if (src === -1) return;
    // "Chart this table" on a table already charted goes to that chart.
    const answerTable = datasetId?.startsWith("answer:") ? Number(datasetId.slice(7)) : NaN;
    const existing = Number.isInteger(answerTable) ? chartOfAnswerTable(cur.blocks, sourceBlockId, answerTable) : null;
    if (existing) {
      revealBlock(existing.id);
      return;
    }
    const source = cur.blocks[src];
    const dataset = source.type === "query" ? chartDataset(source, datasetId) : null;
    const overrides = dataset ? defaultChartOverrides(dataset, source.type === "query" ? source.question : "") : undefined;
    let at = atIndex;
    if (at === undefined) {
      at = src + 1;
      while (at < cur.blocks.length) {
        const b = cur.blocks[at];
        if (b.type !== "chart" || b.sourceBlockId !== sourceBlockId) break;
        at += 1;
      }
    }
    const block: StoredNotebookBlock = {
      type: "chart",
      id: uuid(),
      sourceBlockId,
      ...(datasetId ? { datasetId } : {}),
      ...(overrides ? { overrides } : {}),
    };
    const blocks = [...cur.blocks];
    blocks.splice(at, 0, block);
    setBlocks(blocks);
    setJustAddedChart(block.id);
  };

  /** Every finished answer of a saved conversation, appended in order. */
  const importConversation = (conversationId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const convo = conversations.load(conversationId);
    if (!convo) return;
    const turns = turnsFromConversation(convo).filter((t) => t.assistantText);
    const title =
      cur.blocks.length === 0 && cur.title === "Untitled notebook"
        ? notebookTitleFor(convo.title, turns.map((t) => t.question))
        : cur.title;
    commit({
      ...cur,
      title,
      source: cur.source ?? { conversationId, title: convo.title },
      blocks: [...cur.blocks, ...turns.flatMap(blocksFromTurn)],
    });
    if (!convo.notebookId) conversations.save({ ...convo, notebookId: cur.id });
    toast.show(`Imported ${turns.length} answer${turns.length === 1 ? "" : "s"}`, "success");
  };

  // A question and the charts straight after it are one section
  // (`lib/sections.ts`): it moves, hides, duplicates and goes as one.
  const removeBlock = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const r = removeUnit(cur.blocks, cur.blocks.findIndex((b) => b.id === blockId));
    if (!r) return;
    setBlocks(r.blocks);
    if (selectedId && r.removed.some((b) => b.id === selectedId)) setSelectedId(null);
    const charts = r.removed.length - 1;
    undoToast(
      r.removed[0].type === "query" && charts > 0
        ? `Question and its ${charts === 1 ? "chart" : `${charts} charts`} removed`
        : `${r.removed[0].type === "chart" ? "Chart" : r.removed[0].type === "prose" ? "Text" : "Question"} removed`,
    );
  };

  /** A copy just below. A question keeps its answer, edits and versions
   * and brings copies of its section's charts; a chart keeps its source
   * and settings. */
  const duplicateBlock = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const r = duplicateUnit(cur.blocks, cur.blocks.findIndex((b) => b.id === blockId), uuid);
    if (!r) return;
    setBlocks(r.blocks);
    requestAnimationFrame(() => document.getElementById(`block-${r.firstId}`)?.focus());
  };

  /** One unit (a section, or a block on its own) up or down. */
  const moveBlock = (blockId: string, dir: -1 | 1) => {
    const cur = nbRef.current;
    if (!cur) return;
    const next = moveUnit(cur.blocks, cur.blocks.findIndex((b) => b.id === blockId), dir);
    if (!next) return;
    setBlocks(next);
    // Keep keyboard focus on the block that moved.
    requestAnimationFrame(() => document.getElementById(`block-${blockId}`)?.focus());
  };

  const dropBlock = (blockId: string, at: number) => {
    const cur = nbRef.current;
    if (!cur) return;
    const next = moveUnitTo(cur.blocks, cur.blocks.findIndex((b) => b.id === blockId), at);
    if (next) setBlocks(next);
  };

  const toggleHidden = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const next = toggleUnitHidden(cur.blocks, cur.blocks.findIndex((b) => b.id === blockId));
    if (next) setBlocks(next);
  };

  const setAttached = (chartId: string, attach: boolean) => {
    const cur = nbRef.current;
    if (!cur) return;
    const next = attach ? attachChart(cur.blocks, chartId) : detachChart(cur.blocks, chartId);
    if (!next) return;
    setBlocks(next);
    requestAnimationFrame(() => document.getElementById(`block-${chartId}`)?.focus());
  };

  /** Signed in and in the account: to Trash (30 days). Otherwise removed from this device. */
  const handleDeleteNotebook = async (id: string) => {
    const r = await notebookSync().trash(id);
    if (r === "failed") {
      toast.show("Couldn't reach your account, so it wasn't deleted. Try again in a moment.", "error");
      return;
    }
    if (r === "conflict") {
      toast.show("It was changed on another device, so it wasn't deleted. Open it to review.", "info");
      return;
    }
    if (r === "trashed") toast.show("Moved to Trash. It stays there 30 days.", "info");
    setIndex(notebooks.list());
    if (id === notebookId) router.push(`/notebook/${uuid()}?new=1`);
  };

  /** Conflict: take the account's copy; this device's goes on the undo stack. */
  const takeTheirs = async () => {
    const mine = nbRef.current;
    if (!(await notebookSync().useTheirs(notebookId))) return;
    load();
    if (mine) {
      hist.current = pushStep(hist.current, mine);
      syncHistoryState();
      flushHistory();
    }
    toast.show("Showing the other device's copy. Undo brings yours back.", "info");
  };

  const exportAs = async (format: "md" | "pdf" | "docx") => {
    const cur = nbRef.current;
    if (!cur) return;
    try {
      if (format === "md") {
        downloadBlob(new Blob([exportNotebookAsMarkdown(cur, getCachedDatasetTitles())], { type: "text/markdown" }), documentTitle(cur), "md");
        // The charts the Markdown refers to, saved beside it as PNGs.
        for (const c of markdownCharts(cur)) await downloadChartPng(c.chart, c.file);
      } else {
        const report = buildReport(cur, getCachedDatasetTitles());
        const blob = format === "pdf" ? await exportNotebookAsPdf(report) : await exportNotebookAsDocx(report);
        downloadBlob(blob, report.title, format);
      }
      toast.show(`Downloaded ${format === "md" ? "Markdown" : format === "pdf" ? "PDF" : "Word"} export`, "success");
    } catch {
      toast.show(`Could not build the ${format === "pdf" ? "PDF" : format === "docx" ? "Word document" : "Markdown"}`, "error");
    }
  };

  // Drag to reorder, by the handle. Keyboard: Alt+↑ / Alt+↓ on a block.
  const [dragId, setDragId] = React.useState<string | null>(null);
  const [dropAt, setDropAt] = React.useState<number | null>(null);

  /** What a finished re-run did, said once as a toast. */
  const onRerunSettled = (outcome: RerunOutcome) => {
    if (outcome === "new") undoToast("New answer added. Your earlier answer is kept.");
    else if (outcome === "proposed") toast.show("New answer ready to compare. Your edited answer is unchanged.", "info");
  };

  if (remote === "trashed") return <NotebookMissing trashed onRestore={async () => (await notebookSync().restore(notebookId)) && (setRemote("done"), load())} />;
  if (missing) return remote === "checking" ? null : <NotebookMissing />;
  if (!nb) return null;
  const firstAnswerId = nb.blocks.find((b) => b.type === "query" && b.state === "done" && b.result)?.id;

  const hiddenCount = hiddenBlockCount(nb);
  const exportableCount = nb.blocks.length - hiddenCount;
  // Parts of answers kept out of the export count with hidden blocks.
  const hiddenParts = nb.blocks.reduce((n, b) => n + (b.type === "query" && !b.hidden ? hiddenChunkCount(b) : 0), 0);
  const blockUnits = units(nb.blocks);
  // The first question under a title that says the same thing reads as
  // its subtitle, not as a second heading with the same words.
  const first = nb.blocks[0];
  const subtitleId = first?.type === "query" && titleRepeatsQuestion(nb.title, first.question) ? first.id : null;
  const tables = notebookTables(nb.blocks);
  const canChart = tables.length > 0;
  const mod = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

  return (
    <div className="flex h-[calc(100vh-4rem)] min-h-0">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-hairline bg-surface-soft/50 lg:flex">
        <div className="p-3">
          <Link
            href={`/notebook/${uuid()}?new=1`}
            className="flex w-full items-center justify-center gap-2 border border-ink bg-white px-3 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
          >
            <Plus className="h-3.5 w-3.5" /> New notebook
          </Link>
        </div>
        <div className="flex-1 overflow-y-auto px-2 pb-3">
          <p className="label-caps mb-1 px-2 text-[10px] text-muted">Notebooks</p>
          {index.length + accountOnly.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted">No saved notebooks.</p>
          ) : (
            <ul className="space-y-0.5">
              {index.map((entry) => (
                <li
                  key={entry.id}
                  className={cn(
                    "group flex items-center gap-1 px-2 py-1.5 transition-colors hover:bg-white/70",
                    entry.id === notebookId && "bg-white",
                  )}
                >
                  <Link href={`/notebook/${entry.id}`} className="min-w-0 flex-1" aria-current={entry.id === notebookId ? "page" : undefined}>
                    <span className={cn("line-clamp-1 text-sm", entry.id === notebookId ? "font-medium text-ink" : "text-body")}>
                      {entry.title}
                    </span>
                    <span className="text-[11px] text-muted">{new Date(entry.updatedAt).toLocaleDateString("en-CA")}</span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => void handleDeleteNotebook(entry.id)}
                    className="p-1 text-muted opacity-0 hover:text-error focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={`Delete notebook ${entry.title}`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              ))}
              {accountOnly.map((entry) => (
                <li key={entry.id} className="group flex items-center gap-1 px-2 py-1.5 transition-colors hover:bg-white/70">
                  <Link href={`/notebook/${entry.id}`} className="min-w-0 flex-1">
                    <span className="line-clamp-1 text-sm text-body">{entry.title}</span>
                    <span className="text-[11px] text-muted">
                      {new Date(entry.updatedAt).toLocaleDateString("en-CA")} · in your account
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <TrashList kind="notebooks" onRestored={(id) => router.push(`/notebook/${id}`)} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {/* Sticky document bar: undo, export. */}
        <div data-doc-bar className="sticky top-0 z-40 border-b border-hairline bg-canvas/90 backdrop-blur">
          {stale && (
            <div role="alert" className="border-b border-hairline bg-amber/10 px-4 py-2 md:px-6">
              <p className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink">
                This notebook changed in another tab. Changes here are not being saved.
                <button
                  type="button"
                  onClick={load}
                  className="min-h-8 border border-ink bg-white px-2.5 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
                >
                  Reload
                </button>
              </p>
            </div>
          )}
          <SyncConflictBanner
            id={nb.id}
            onUseTheirs={() => void takeTheirs()}
            onKeptBoth={(copy) => {
              load();
              toast.show("Your copy is saved as a new notebook.", "success", {
                label: "Open it",
                onClick: () => router.push(`/notebook/${copy}`),
              });
            }}
          />
          <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-4 py-2 md:px-6">
            <p className="label-caps min-w-0 flex-1 truncate text-[10px] text-muted">
              {nb.blocks.length} block{nb.blocks.length === 1 ? "" : "s"}
              {hiddenCount + hiddenParts > 0 && ` · ${hiddenCount + hiddenParts} not exported`}
              <span className="hidden sm:inline"> · edited {new Date(nb.updatedAt).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })}</span>
            </p>
            <SyncStatusLine id={nb.id} />
            <IconButton label={coarse ? "Undo" : `Undo (${mod}Z)`} disabled={!history.canUndo} onClick={undo} keys="Meta+Z">
              <Undo2 className="h-4 w-4" />
            </IconButton>
            <IconButton label={coarse ? "Redo" : `Redo (${mod}⇧Z)`} disabled={!history.canRedo} onClick={redo} keys="Meta+Shift+Z">
              <Redo2 className="h-4 w-4" />
            </IconButton>
            <ShareMenu notebookId={nb.id} disabled={nb.blocks.length === 0} />
            <ExportMenu
              onExportMarkdown={() => void exportAs("md")}
              onExportPdf={() => void exportAs("pdf")}
              onExportDocx={() => void exportAs("docx")}
              disabled={nb.blocks.length === 0 || exportableCount === 0}
            />
          </div>
        </div>

        <div className="mx-auto w-full max-w-4xl flex-1 px-3 pb-16 pt-6 md:px-6 md:pt-10">
          {/* The sheet: the document as it will be exported. */}
          <RestoringContext.Provider value={restoring}>
          <article className="border border-hairline bg-white px-4 py-8 sm:px-10 md:px-14 md:py-12">
            <header className="mb-8">
              <div className="rule-double mb-6 flex items-center justify-between gap-4">
                <span className="label-caps text-[10px] text-muted">Notebook</span>
                <span className="label-caps text-right text-[10px] text-muted">
                  {new Date(nb.createdAt).toLocaleDateString("en-CA", { dateStyle: "long" })}
                </span>
              </div>
              {titleEditing ? (
                <input
                  autoFocus
                  value={titleDraft}
                  aria-label="Notebook title"
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={(e) => {
                    setTitleEditing(false);
                    if (e.currentTarget.dataset.cancelled) return;
                    if (titleDraft.trim() && titleDraft !== nb.title) commit({ ...nb, title: titleDraft.trim() });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    if (e.key === "Escape") {
                      e.currentTarget.dataset.cancelled = "1";
                      setTitleDraft(nb.title);
                      e.currentTarget.blur();
                    }
                  }}
                  className="w-full border-b border-hairline bg-transparent font-sans text-3xl font-light tracking-[-0.015em] text-ink focus:border-navy focus:outline-none md:text-[40px] md:leading-tight"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setTitleDraft(nb.title);
                    setTitleEditing(true);
                  }}
                  className="group/title flex w-full items-start gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                >
                  <h1 className="font-sans text-3xl font-light leading-[1.08] tracking-[-0.015em] text-ink md:text-[44px]">
                    {nb.title || "Untitled notebook"}
                  </h1>
                  <Pencil className="mt-3 h-4 w-4 shrink-0 text-muted opacity-0 group-hover/title:opacity-100" />
                </button>
              )}
              {nb.source && (
                <Link
                  href={`/chat/${nb.source.conversationId}`}
                  className="mt-3 inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  From the conversation “{nb.source.title}”
                  <ArrowUpRight className="h-3 w-3" />
                </Link>
              )}
            </header>

            {nb.blocks.length === 0 ? (
              <NotebookEmpty onAsk={ask} onAdd={(k) => addBlock(k)} onImport={importConversation} />
            ) : (
              <div onDragOver={(e) => dragId && e.preventDefault()}>
                {blockUnits.map((u, k) => {
                  const members = nb.blocks.slice(u.start, u.end);
                  const section = members.length > 1;
                  return (
                    <React.Fragment key={members[0].id}>
                      <BlockInsert
                        onAdd={(kind) => addBlock(kind, u.start)}
                        tables={tables}
                        onAddChart={(t) => addChart(t.sourceBlockId, t.datasetId, u.start)}
                        canChart={canChart}
                        active={dragId !== null && dropAt === u.start}
                      />
                      <div
                        data-section={section ? "" : undefined}
                        // A section is marked by a quiet rule down its left edge.
                        className={cn(section && "relative before:absolute before:-left-2 before:bottom-3 before:top-3 before:w-0.5 before:bg-surface-card sm:before:-left-4")}
                      >
                        {members.map((b, m) => {
                          const i = u.start + m;
                          return (
                            <NotebookBlock
                              key={b.id}
                              block={b}
                              blocks={nb.blocks}
                              index={i}
                              count={nb.blocks.length}
                              section={section ? { charts: members.length - 1, member: m > 0 } : null}
                              canMoveUp={k > 0}
                              canMoveDown={k < blockUnits.length - 1}
                              asSubtitle={b.id === subtitleId}
                              selected={selectedId === b.id}
                              flash={flashId === b.id}
                              onSelect={() => setSelectedId(b.id)}
                              editHint={!hintSeen && b.id === firstAnswerId ? (coarse ? "Tap" : "Click") : null}
                              onAnswerEdited={markEdited}
                              onRerunSettled={onRerunSettled}
                              undoToast={undoToast}
                              dragging={dragId !== null && members.some((x) => x.id === dragId)}
                              onMove={(dir) => moveBlock(b.id, dir)}
                              onRemove={() => removeBlock(b.id)}
                              onDuplicate={() => duplicateBlock(b.id)}
                              onToggleHidden={() => toggleHidden(b.id)}
                              onDetach={b.type === "chart" ? (attach) => setAttached(b.id, attach) : undefined}
                              onUpdate={updateBlock}
                              onAddChart={(id, ds) => addChart(id, ds)}
                              startEditing={b.id === justAddedChart}
                              onRunFinished={onRunFinished}
                              onDragStart={() => setDragId(b.id)}
                              onDragEnd={() => {
                                if (dragId && dropAt !== null) dropBlock(dragId, dropAt);
                                setDragId(null);
                                setDropAt(null);
                              }}
                              onDragOverHalf={(after) => dragId && setDropAt(after ? u.end : u.start)}
                            />
                          );
                        })}
                      </div>
                    </React.Fragment>
                  );
                })}
                <BlockInsert
                  onAdd={(kind) => addBlock(kind, nb.blocks.length)}
                  tables={tables}
                  onAddChart={(t) => addChart(t.sourceBlockId, t.datasetId, nb.blocks.length)}
                  canChart={canChart}
                  active={dragId !== null && dropAt === nb.blocks.length}
                />
              </div>
            )}
          </article>
          </RestoringContext.Provider>

          {NOTEBOOK_FIRST && nb.blocks.length > 0 && <AskBar onAsk={ask} />}
        </div>
      </div>
      <FormatBar />
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
  keys,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
  keys?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-keyshortcuts={keys}
      className="inline-flex items-center justify-center p-2 text-muted hover:bg-white hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-30 disabled:hover:bg-transparent [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
    >
      {children}
    </button>
  );
}

/**
 * The notebook's own ask: a question asked here lands as a block with
 * its answer, sources and charts, without going back to chat.
 */
function AskBar({ onAsk, autoFocus }: { onAsk: (q: string) => void; autoFocus?: boolean }) {
  const [q, setQ] = React.useState("");
  const submit = () => {
    if (!q.trim()) return;
    onAsk(q);
    setQ("");
  };
  return (
    <form
      className="mt-6 flex items-end gap-2 border border-ink bg-white p-2 focus-within:ring-2 focus-within:ring-navy/30"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Sparkles className="mb-2.5 ml-1.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
      <textarea
        value={q}
        autoFocus={autoFocus}
        rows={1}
        aria-label="Ask a question"
        placeholder="Ask a question…"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
        className="max-h-40 min-h-[40px] flex-1 resize-none bg-transparent px-1 py-2 text-[15px] text-ink placeholder:text-muted focus:outline-none"
      />
      <button
        type="submit"
        disabled={!q.trim()}
        className="bg-coral px-4 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-white hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 disabled:opacity-30"
      >
        Ask
      </button>
    </form>
  );
}

function NotebookEmpty({
  onAsk,
  onAdd,
  onImport,
}: {
  onAsk: (q: string) => void;
  onAdd: (k: "prose" | "query") => void;
  onImport: (conversationId: string) => void;
}) {
  // Rendered only after the notebook loads client-side, so reading
  // storage in the initializer never runs on the server.
  const [recent] = React.useState(() => conversations.list().slice(0, 5));
  return (
    <div className="space-y-8">
      <div>
        <p className="text-[15px] leading-relaxed text-body">
          Ask about federal spending, Statistics Canada series or what a leader’s office has disclosed. Each answer
          arrives with its sources and charts you can reshape, then export as PDF or Word.
        </p>
        <AskBar onAsk={onAsk} autoFocus />
        <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted">
          <button type="button" onClick={() => onAdd("prose")} className="inline-flex items-center gap-1 px-1.5 py-1 hover:text-ink">
            <FileText className="h-3.5 w-3.5" /> Start with text
          </button>
          <button type="button" onClick={() => onAdd("query")} className="inline-flex items-center gap-1 px-1.5 py-1 hover:text-ink">
            <MessageSquare className="h-3.5 w-3.5" /> Draft a question
          </button>
        </div>
      </div>
      {recent.length > 0 && (
        <div className="border-t border-hairline pt-6">
          <p className="text-sm font-medium text-ink">Or bring in a conversation</p>
          <p className="mt-0.5 text-xs text-muted">Every answer comes across with its numbers, sources and charts. Nothing re-runs.</p>
          <ul className="mt-3 divide-y divide-hairline">
            {recent.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => onImport(c.id)}
                  className="flex w-full items-center gap-3 py-2.5 text-left text-sm text-body hover:text-ink"
                >
                  <MessageSquare className="h-4 w-4 shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  <span className="text-[11px] text-muted">{new Date(c.updatedAt).toLocaleDateString("en-CA")}</span>
                  <ChevronRight className="h-4 w-4 text-muted" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function BlockInsert({
  onAdd,
  tables,
  onAddChart,
  canChart,
  active,
}: {
  onAdd: (k: BlockKind) => void;
  /** Tables a chart could be made from. */
  tables: NotebookTable[];
  onAddChart: (t: NotebookTable) => void;
  canChart: boolean;
  /** A dragged block would land here. */
  active: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const [picking, setPicking] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setOpen(false);
        setPicking(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const item = (kind: BlockKind, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      onClick={() => {
        onAdd(kind);
        setOpen(false);
      }}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-soft focus-visible:bg-surface-soft focus-visible:outline-none"
    >
      {icon} {label}
    </button>
  );
  return (
    <div
      ref={ref}
      className="group/insert relative h-6 sm:h-8"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          setOpen(false);
          setPicking(false);
        }
      }}
    >
      <div className={cn("absolute inset-x-0 top-1/2 h-px transition-colors", active ? "h-0.5 bg-navy" : "bg-transparent group-hover/insert:bg-hairline")} />
      <div className="relative flex h-full items-center justify-center">
        <button
          type="button"
          aria-label="Insert a block here"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            "inline-flex h-6 w-6 items-center justify-center rounded-full border border-hairline bg-white text-muted transition-opacity hover:border-ink/30 hover:text-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy group-hover/insert:opacity-100",
            open ? "opacity-100" : "opacity-0 [@media(hover:none)]:opacity-60",
          )}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        {open && !picking && (
          <div className="absolute top-7 z-10 flex gap-0.5 border border-hairline bg-white p-1 shadow-md">
            {item("prose", <FileText className="h-3.5 w-3.5" />, "Text")}
            {item("query", <MessageSquare className="h-3.5 w-3.5" />, "Question")}
            {canChart && (
              <button
                type="button"
                onClick={() => setPicking(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-soft focus-visible:bg-surface-soft focus-visible:outline-none"
              >
                <ChartIcon className="h-3.5 w-3.5" /> Chart
              </button>
            )}
          </div>
        )}
        {open && picking && (
          <TablePicker
            tables={tables}
            onPick={(t) => {
              onAddChart(t);
              setOpen(false);
              setPicking(false);
            }}
          />
        )}
      </div>
    </div>
  );
}

/** "Chart which table?": every table in the notebook, by question. */
function TablePicker({ tables, onPick }: { tables: NotebookTable[]; onPick: (t: NotebookTable) => void }) {
  const first = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => first.current?.focus(), []);
  const byQuestion = new Map<string, NotebookTable[]>();
  for (const t of tables) byQuestion.set(t.sourceBlockId, [...(byQuestion.get(t.sourceBlockId) ?? []), t]);
  let n = 0;
  return (
    <div
      role="menu"
      aria-label="Chart which table?"
      className="absolute top-7 z-20 max-h-80 w-[min(26rem,calc(100vw-2rem))] overflow-y-auto border border-ink bg-white text-left shadow-md"
    >
      <p className="label-caps border-b border-hairline px-3 py-2 text-[10px] text-muted">Chart which table?</p>
      {[...byQuestion.values()].map((group) => (
        <div key={group[0].sourceBlockId} className="border-b border-hairline last:border-b-0">
          <p className="px-3 pt-2 text-xs font-medium text-ink">{truncate(group[0].question, 80)}</p>
          {group.map((t) => {
            const isFirst = n++ === 0;
            return (
              <button
                key={t.datasetId}
                ref={isFirst ? first : undefined}
                type="button"
                role="menuitem"
                onClick={() => onPick(t)}
                className="flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left text-sm text-body hover:bg-surface-soft focus-visible:bg-surface-soft focus-visible:outline-none"
              >
                <TableLabel table={t} />
                <span className="label-caps shrink-0 text-[10px] text-muted">{t.rows} rows</span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** What sets a table apart first ("by department, 2025"), its dataset under it. */
function TableLabel({ table }: { table: NotebookTable }) {
  const cut = table.label.lastIndexOf(" — ");
  const [lead, under] =
    table.kind === "answer"
      ? [table.label, "Table in the answer"]
      : cut > 0
        ? [table.label.slice(cut + 3), table.label.slice(0, cut)]
        : [table.label, ""];
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{lead}</span>
      {under && <span className="truncate text-xs text-muted">{under}</span>}
    </span>
  );
}

/** Touch targets: at least 44px on a coarse pointer. */
const TOUCH = "[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11";

/** What a tap on an unselected block must not do on its first touch:
 * open an editor or place a caret. Links and buttons still work. */
const EDIT_TARGET = '[contenteditable="plaintext-only"], [contenteditable="true"], textarea, input, [data-edit-trigger]';

function NotebookBlock({
  block,
  blocks,
  index,
  count,
  section,
  canMoveUp,
  canMoveDown,
  asSubtitle,
  selected,
  flash,
  onSelect,
  editHint,
  onAnswerEdited,
  onRerunSettled,
  undoToast,
  dragging,
  onMove,
  onRemove,
  onDuplicate,
  onToggleHidden,
  onDetach,
  onUpdate,
  onAddChart,
  startEditing,
  onRunFinished,
  onDragStart,
  onDragEnd,
  onDragOverHalf,
}: {
  block: StoredNotebookBlock;
  blocks: StoredNotebookBlock[];
  index: number;
  count: number;
  /** In a section: how many charts it has, and whether this block is
   * one of them (not the question heading it). */
  section: { charts: number; member: boolean } | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** The question repeats the notebook title: shown as its subtitle. */
  asSubtitle: boolean;
  /** The block whose toolbar is showing. */
  selected: boolean;
  /** Just added from chat: highlighted once. */
  flash: boolean;
  onSelect: () => void;
  /** "Click" / "Tap" for the one-time editing hint, or null. */
  editHint: "Click" | "Tap" | null;
  onAnswerEdited: () => void;
  onRerunSettled: (outcome: RerunOutcome) => void;
  undoToast: (text: string) => void;
  dragging: boolean;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onToggleHidden: () => void;
  /** Charts: detach from the question's section (false) or attach back (true). */
  onDetach?: (attach: boolean) => void;
  onUpdate: UpdateBlock;
  onAddChart: (sourceBlockId: string, datasetId?: string) => void;
  startEditing: boolean;
  onRunFinished: (blockId: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverHalf: (after: boolean) => void;
}) {
  const label = block.type === "chart" ? "Chart" : block.type === "prose" ? "Text" : "Question";
  // What a toolbar button acts on: a question heads its section.
  const heads = block.type === "query" && section && !section.member;
  const whole = heads ? `question and ${section.charts === 1 ? "its chart" : `its ${section.charts} charts`}` : label.toLowerCase();
  const moveWhat = section ? "Move section" : "Move";
  // Selection, not hover, shows a block's toolbar: click or tap a block
  // (or move focus into it) and its controls appear; hidden controls
  // take no clicks. On touch the first tap selects and the second
  // edits, so scrolling past a block never drops a caret into it.
  const ref = React.useRef<HTMLElement>(null);
  const live = React.useRef({ selected, onSelect });
  React.useEffect(() => {
    live.current = { selected, onSelect };
  });
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let start: { x: number; y: number } | null = null;
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      start = t ? { x: t.clientX, y: t.clientY } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      if (live.current.selected || !start || !t) return;
      if (Math.abs(t.clientX - start.x) > 10 || Math.abs(t.clientY - start.y) > 10) return;
      const target = e.target as HTMLElement;
      if (!target.closest?.(EDIT_TARGET) || target.closest?.("[data-md-skip]")) {
        live.current.onSelect();
        return;
      }
      // Cancels the click (and the focus) this tap would make.
      e.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && !el.contains(active)) active.blur();
      live.current.onSelect();
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchend", onEnd, { passive: false });
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchend", onEnd);
    };
  }, []);
  return (
    <section
      ref={ref}
      data-notebook-block
      onPointerDown={(e) => {
        if (e.pointerType !== "touch" && !selected) onSelect();
      }}
      onFocus={() => {
        if (!selected) onSelect();
      }}
      id={`block-${block.id}`}
      tabIndex={-1}
      aria-label={`${label} block ${index + 1} of ${count}${section ? (section.member ? ", in the question's section" : `, with ${section.charts === 1 ? "its chart" : `its ${section.charts} charts`}`) : ""}`}
      onKeyDown={(e) => {
        // Alt+↑/↓ moves the block; works from any control inside it
        // except text fields, where Alt+arrows move the caret.
        if (!e.altKey || isEditable(e.target)) return;
        if (e.key === "ArrowUp") {
          e.preventDefault();
          onMove(-1);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          onMove(1);
        }
      }}
      onDragOver={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onDragOverHalf(e.clientY > rect.top + rect.height / 2);
      }}
      className={cn(
        // scroll-mt clears the sticky document bar, and the toolbar that
        // floats above a block, when a block is
        // scrolled to (?focus=, "Chart this table").
        "group relative -mx-3 scroll-mt-24 px-3 py-3 outline-none transition-[background-color,box-shadow] duration-300 focus-visible:ring-2 focus-visible:ring-navy sm:-mx-5 sm:px-5",
        // Pointer: a hairline frame on hover says "this is one piece".
        "[@media(hover:hover)]:hover:shadow-[0_0_0_1px_rgba(26,26,26,0.14)]",
        selected && "is-active shadow-[0_0_0_1px_rgba(31,68,112,0.45)] [@media(hover:hover)]:hover:shadow-[0_0_0_1px_rgba(31,68,112,0.45)]",
        flash && "bg-amber/10",
        block.hidden && "border border-dashed border-hairline",
        dragging && "opacity-40",
      )}
    >
      <div
        className={cn(
          // Above the chart's own floating toolbar (z-20), which used to
          // sit over "Move up" and take its clicks.
          "absolute -top-4 right-2 z-30 flex transition-opacity",
          selected
            ? "opacity-100"
            : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100",
        )}
      >
        <div role="toolbar" aria-label={`${label} block`} className="flex items-center gap-0.5 border border-hairline bg-white p-0.5 shadow-sm">
          <span
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", block.id);
              onDragStart();
            }}
            onDragEnd={onDragEnd}
            title="Drag to move (or Alt+↑ / Alt+↓)"
            className="hidden cursor-grab p-1 text-muted hover:bg-surface-soft hover:text-ink active:cursor-grabbing [@media(hover:hover)]:inline-flex"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
          <ActionButton label={`${moveWhat} up (Alt+↑)`} disabled={!canMoveUp} onClick={() => onMove(-1)}>
            <ArrowUp className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton label={`${moveWhat} down (Alt+↓)`} disabled={!canMoveDown} onClick={() => onMove(1)}>
            <ArrowDown className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton
            label={block.hidden ? `Include ${whole} in the export` : `Keep ${whole} out of the export`}
            pressed={Boolean(block.hidden)}
            onClick={onToggleHidden}
          >
            {block.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </ActionButton>
          <ActionButton label={`Duplicate ${whole}`} onClick={onDuplicate}>
            <Copy className="h-3.5 w-3.5" />
          </ActionButton>
          {block.type === "chart" && onDetach && section?.member && (
            <ActionButton label="Detach from question (move this chart on its own)" onClick={() => onDetach(false)}>
              <Unlink className="h-3.5 w-3.5" />
            </ActionButton>
          )}
          {block.type === "chart" && onDetach && block.detached && blocks.some((b) => b.id === block.sourceBlockId) && (
            <ActionButton label="Attach to its question" onClick={() => onDetach(true)}>
              <Link2 className="h-3.5 w-3.5" />
            </ActionButton>
          )}
          <ActionButton label={`Remove ${whole}`} onClick={onRemove} danger>
            <Trash2 className="h-3.5 w-3.5" />
          </ActionButton>
        </div>
      </div>
      {/* Dimmed rather than collapsed: research is still being worked
          on, and hiding its contents would make the flag feel like a
          delete. The tag carries the meaning. */}
      <div className={block.hidden ? "opacity-50" : undefined}>
        {block.type === "prose" ? (
          <ProseBlock block={block} onUpdate={onUpdate} />
        ) : block.type === "chart" ? (
          <ChartBlock
            block={block}
            blocks={blocks}
            onChangeSource={(sourceBlockId, datasetId) =>
              onUpdate(block.id, (b) => (b.type === "chart" ? { ...b, sourceBlockId, datasetId } : b))
            }
            onChangeOverrides={(overrides, opts) => {
              const wasCustom = Object.keys(block.overrides ?? {}).length > 0;
              onUpdate(block.id, (b) => (b.type === "chart" ? { ...b, overrides } : b), opts);
              if (wasCustom && Object.keys(overrides ?? {}).length === 0) undoToast("Chart reset to the automatic chart");
            }}
            startEditing={startEditing}
          />
        ) : (
          <QueryBlock
            block={block}
            onUpdate={onUpdate}
            onAddChart={onAddChart}
            onRunFinished={onRunFinished}
            editHint={editHint}
            onAnswerEdited={onAnswerEdited}
            onRerunSettled={onRerunSettled}
            undoToast={undoToast}
            asSubtitle={asSubtitle}
          />
        )}
      </div>
      {block.hidden && (
        <p className="mt-3 inline-flex items-center gap-1.5 bg-surface-soft px-2 py-1 text-[11px] text-muted">
          <EyeOff className="h-3 w-3" /> Working notes · not exported
        </p>
      )}
    </section>
  );
}

function ActionButton({
  label,
  onClick,
  disabled,
  pressed,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      className={cn(
        "inline-flex items-center justify-center p-1 text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-30",
        TOUCH,
        danger ? "hover:bg-error/10 hover:text-error" : "hover:bg-surface-soft hover:text-ink",
        pressed && "text-navy",
      )}
    >
      {children}
    </button>
  );
}

/** A notebook URL this browser has no notebook for. */
function NotebookMissing({ trashed, onRestore }: { trashed?: boolean; onRestore?: () => void } = {}) {
  if (trashed) {
    return (
      <div className="mx-auto flex h-[calc(100vh-4rem)] max-w-xl flex-col justify-center px-6">
        <article className="border border-hairline bg-white px-6 py-10 md:px-10">
          <p className="label-caps text-[10px] text-muted">Notebook</p>
          <h1 className="mt-3 font-sans text-2xl font-light leading-tight tracking-[-0.01em] text-ink md:text-3xl">
            This notebook is in Trash.
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-body">
            It was deleted, here or on another device. It stays in Trash for 30 days.
          </p>
          <div className="mt-6 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onRestore}
              className="inline-flex min-h-9 items-center bg-coral px-3 font-mono text-[11px] uppercase tracking-[0.12em] text-white hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
            >
              Restore
            </button>
            <Link
              href="/notebook"
              className="inline-flex min-h-9 items-center border border-ink bg-white px-3 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
            >
              Your notebooks
            </Link>
          </div>
        </article>
      </div>
    );
  }
  return (
    <div className="mx-auto flex h-[calc(100vh-4rem)] max-w-xl flex-col justify-center px-6">
      <article className="border border-hairline bg-white px-6 py-10 md:px-10">
        <p className="label-caps text-[10px] text-muted">Notebook</p>
        <h1 className="mt-3 font-sans text-2xl font-light leading-tight tracking-[-0.01em] text-ink md:text-3xl">
          This notebook is saved on the device that made it.
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-body">
          Notebooks live in the browser they were made in, so a link to one opens nothing anywhere else. Ask the
          sender for the PDF.
        </p>
        <div className="mt-6 flex flex-wrap gap-2">
          <Link
            href="/notebook"
            className="inline-flex min-h-9 items-center border border-ink bg-white px-3 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
          >
            Your notebooks
          </Link>
          <Link
            href={`/notebook/${uuid()}?new=1`}
            className="inline-flex min-h-9 items-center bg-coral px-3 font-mono text-[11px] uppercase tracking-[0.12em] text-white hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
          >
            New notebook
          </Link>
        </div>
      </article>
    </div>
  );
}

/**
 * A text block: written in place, like an answer (`RichEditable`), with
 * the shared format bar. "Edit source" opens the Markdown, with the
 * older toolbar (headings, bold, italics, size, colour) over it.
 */
function ProseBlock({ block, onUpdate }: { block: StoredNotebookBlockProse; onUpdate: UpdateBlock }) {
  const restoring = React.useContext(RestoringContext);
  // A new, empty block takes the caret at once (not one brought back by undo).
  const [autoFocus] = React.useState(() => block.markdown === "" && !restoring.current);
  const [source, setSource] = React.useState(false);
  // The text when source editing began: Esc puts it back.
  const atFocus = React.useRef<string | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = React.useState<Selection>({ start: 0, end: 0 });

  const setMarkdown = (markdown: string, opts?: CommitOptions) =>
    onUpdate(block.id, (b) => (b.type === "prose" ? { ...b, markdown } : b), opts);

  const trackSelection = () => {
    const el = textareaRef.current;
    if (!el) return;
    setSelection({ start: el.selectionStart, end: el.selectionEnd });
  };

  // A toolbar edit rewrites the whole string, so the caret is put back
  // deliberately after React commits the new value.
  const applyEdit = (result: EditResult) => {
    setMarkdown(result.markdown);
    setSelection(result.selection);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(result.selection.start, result.selection.end);
    });
  };

  if (source) {
    return (
      <div>
        <ProseToolbar markdown={block.markdown} selection={selection} onApply={applyEdit} />
        <Textarea
          ref={textareaRef}
          autoFocus
          value={block.markdown}
          aria-label="Text block source (Markdown)"
          onFocus={() => {
            if (atFocus.current === null) atFocus.current = block.markdown;
          }}
          onChange={(e) => {
            setMarkdown(e.target.value, { coalesce: `prose:${block.id}` });
            trackSelection();
          }}
          onSelect={trackSelection}
          onKeyUp={trackSelection}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // Esc cancels: the text goes back to what it was when
              // editing began. Leaving any other way keeps the edit.
              e.preventDefault();
              const was = atFocus.current;
              if (was !== null && was !== block.markdown) setMarkdown(was, { coalesce: `prose:${block.id}` });
              atFocus.current = null;
              setSource(false);
            }
          }}
          onClick={trackSelection}
          rows={6}
          placeholder="Write in Markdown…"
          className="min-h-[110px] resize-y font-mono text-[13px] leading-relaxed"
        />
        <div className="mt-1.5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              atFocus.current = null;
              setSource(false);
            }}
            className={cn(MONO_BTN, "border-ink bg-white text-ink hover:bg-ink hover:text-white")}
          >
            Done
          </button>
          <span className="text-[11px] text-muted">Markdown source · Esc puts back the text from before</span>
        </div>
      </div>
    );
  }

  return (
    <RichEditable
      // Undo, redo or a source edit redraws it from the stored text.
      key={block.markdown}
      label="Text"
      headingLevel={2}
      placeholder="Write here…"
      // Only while it is still empty: a remount after saving must not take the caret back.
      autoFocus={autoFocus && block.markdown === ""}
      onCommit={(markdown) => {
        if (markdown !== block.markdown) setMarkdown(markdown);
      }}
      onSource={() => setSource(true)}
      className="min-h-[1.7em] text-[15px] leading-relaxed text-body"
    >
      {block.markdown.trim() ? (
        <ReactMarkdown remarkPlugins={proseRemarkPlugins} rehypePlugins={proseRehypePlugins} components={proseComponents}>
          {block.markdown}
        </ReactMarkdown>
      ) : null}
    </RichEditable>
  );
}

/** A run's stream, parsed into the result a question block keeps. */
function streamAnswer(
  block: StoredNotebookBlockQuery,
  question: string,
  on: {
    progress: (label: string) => void;
    text: (soFar: string) => void;
    done: (result: AnswerResult) => void;
    error: (message: string) => void;
  },
): Promise<void> {
  let sql = "";
  let result = EMPTY_RESULT_ROWS;
  const pkgTitles: Record<string, string> = {};
  let localAssistantText = "";
  const sources: StoredSource[] = [];
  const frames: SourceFrame[] = [];
  const sqlFrames: SqlFrame[] = [];
  // A stream that dies with the page is an interruption, settled on the
  // next load; not an error to save.
  const fail = (message: string) => {
    if (!pageUnloading) on.error(message);
  };
  return streamChat(
    // The dataset scope this block may carry from older notebooks is
    // no longer sent: the agent pipeline ignores it.
    { conversation_id: block.conversationId, question, history: [] },
    {
      onEvent: (event) => {
        switch (event.name) {
          case "datasets_ranked":
            rememberDatasetTitles(event.payload.candidates);
            for (const c of event.payload.candidates) {
              const t = c.title?.trim();
              if (t) pkgTitles[c.package_id] = t;
            }
            break;
          case "tool_started":
            on.progress(event.payload.label);
            break;
          case "sql_guarded":
            if (event.payload.accepted) sql = event.payload.sql_final;
            break;
          case "sql_executed":
            if (result.rows.length > 0 && sql) sqlFrames.push({ sql, rows: result.rows });
            result = seedPreviewRows(event.payload.sample_rows);
            break;
          case "source_data":
            if (!sources.some((x) => x.tableId === event.payload.table_id)) {
              sources.push({
                tableId: event.payload.table_id,
                title: event.payload.title,
                url: event.payload.url,
                source: event.payload.source,
              });
            }
            frames.push({
              source: event.payload.source,
              tableId: event.payload.table_id,
              title: event.payload.title,
              url: event.payload.url,
              request: event.payload.request,
              rows: event.payload.rows,
            });
            result = {
              rows: event.payload.source === "statcan" ? pivotSourceRows(event.payload.rows) : event.payload.rows,
              ownerCallId: `${event.payload.source}:${event.payload.table_id}`,
            };
            break;
          case "tool_result": {
            const coverage = event.payload.coverage;
            const target = [...frames].reverse().find((f) => !f.coverage);
            if (coverage && target) target.coverage = coverage;
            break;
          }
          case "rows":
            result = mergeRowsFrame(result, event.payload);
            break;
          case "message_delta":
            localAssistantText += event.payload.delta;
            on.text(localAssistantText);
            break;
        }
      },
      onDone: () => {
        // Cite what the answer cites, not every candidate the search
        // ranked.
        const packageIds = citedPackageIds(localAssistantText);
        const packageTitles: Record<string, string> = {};
        for (const id of packageIds) if (pkgTitles[id]) packageTitles[id] = pkgTitles[id];
        if (sql && result.rows.length > 0 && !sqlFrames.some((f) => f.rows === result.rows)) {
          sqlFrames.push({ sql, rows: result.rows });
        }
        const datasets = datasetsFromFrames(frames, sqlFrames);
        const last = datasets[datasets.length - 1];
        on.done({
          assistantText: localAssistantText,
          sql,
          rows: last?.rows ?? result.rows,
          packageIds,
          packageTitles,
          sources,
          datasets,
        });
      },
      onError: (err) => fail(err.message),
    },
    new AbortController().signal,
  ).catch((err) => fail((err as Error).message));
}

const SMALL_BTN = cn(
  "inline-flex min-h-7 items-center gap-1 px-1.5 py-0.5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy",
  TOUCH,
);
const MONO_BTN = cn(
  "inline-flex min-h-8 items-center gap-1.5 border px-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.1em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy",
  TOUCH,
);

function QueryBlock({
  block,
  onUpdate,
  onAddChart,
  onRunFinished,
  editHint,
  onAnswerEdited,
  onRerunSettled,
  undoToast,
  asSubtitle = false,
}: {
  block: StoredNotebookBlockQuery;
  asSubtitle?: boolean;
  onUpdate: UpdateBlock;
  onAddChart: (sourceBlockId: string, datasetId?: string) => void;
  onRunFinished: (blockId: string) => void;
  editHint: "Click" | "Tap" | null;
  onAnswerEdited: () => void;
  onRerunSettled: (outcome: RerunOutcome) => void;
  undoToast: (text: string) => void;
}) {
  const restoring = React.useContext(RestoringContext);
  const [draft, setDraft] = React.useState(block.question);
  const [editing, setEditing] = React.useState(
    () => !block.result && block.state === "idle" && !block.autoRun && !restoring.current,
  );
  const [assistantText, setAssistantText] = React.useState("");
  const [progress, setProgress] = React.useState("");
  const [showData, setShowData] = React.useState(false);
  const [comparing, setComparing] = React.useState(false);
  /** The whole answer as Markdown ("Edit source"), or null. */
  const [sourceDraft, setSourceDraft] = React.useState<string | null>(null);

  // The draft follows the question when it changes from outside (undo,
  // another answer shown).
  const [draftFor, setDraftFor] = React.useState(block.question);
  if (draftFor !== block.question) {
    setDraftFor(block.question);
    setDraft(block.question);
  }

  const rows = block.result?.rows ?? [];
  const chartable = rows.length >= 2 && Object.keys(rows[0] ?? {}).length >= 2;

  const titleIds = block.result?.packageIds;
  const referencedIds = React.useMemo(() => titleIds ?? [], [titleIds]);
  const titles = useDatasetTitles(referencedIds, block.result?.packageTitles);

  const update = (patch: (b: StoredNotebookBlockQuery) => StoredNotebookBlockQuery, opts?: CommitOptions) =>
    onUpdate(block.id, (b) => (b.type === "query" ? patch(b) : b), opts);

  const run = async (questionArg?: string) => {
    const question = (questionArg ?? draft).trim();
    if (!question) return;
    setEditing(false);
    setAssistantText("");
    setProgress("");
    setComparing(false);

    if (block.result && block.state === "done") {
      // Asking again with an answer on screen: the answer stays where it
      // is and the reply runs beside it (`startRerun`). One undo step,
      // which takes back the re-run and whatever it led to.
      const id = uuid();
      update((b) => startRerun(b, question, id));
      await streamAnswer(block, question, {
        progress: setProgress,
        text: setAssistantText,
        done: (result) => {
          let outcome: RerunOutcome = "stale";
          update(
            (b) => {
              const r = finishRerun(b, id, result);
              outcome = r.outcome;
              return r.block;
            },
            { history: false },
          );
          if (outcome !== "stale") onRerunSettled(outcome);
        },
        error: (message) => update((b) => failRerun(b, id, message), { history: false }),
      });
      return;
    }

    // First run, or a run after a failure: nothing to keep, so it runs
    // in place. A step only when the question changed. Only the run that
    // is still current may write its result: after an undo mid-run the
    // block is no longer running, and the late answer must not land.
    onUpdate(
      block.id,
      (b) => (b.type === "query" ? beginRerun(b, question) : b),
      question !== block.question ? undefined : { history: false },
    );
    const settle = (patch: (b: StoredNotebookBlockQuery) => StoredNotebookBlockQuery): boolean => {
      let applied = false;
      update(
        (b) => {
          if (b.state !== "running") return b;
          applied = true;
          return patch(b);
        },
        { history: false },
      );
      return applied;
    };
    await streamAnswer(block, question, {
      progress: setProgress,
      text: setAssistantText,
      done: (result) => {
        if (settle((b) => ({ ...b, state: "done", result }))) onRunFinished(block.id);
      },
      error: (message) => void settle((b) => ({ ...b, state: "error", errorMessage: message })),
    });
  };

  // Asked from the ask bar: run once, as soon as it is on the page.
  const started = React.useRef(false);
  React.useEffect(() => {
    if (block.autoRun && block.state === "idle" && !started.current) {
      started.current = true;
      void run(block.question);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [block.autoRun, block.state]);

  const running = block.state === "running";
  const rerun = block.rerun;
  const rerunning = rerun?.state === "running";
  const datasets = block.result?.datasets ?? [];
  const cited = [
    // From the answer as returned: an edit cannot add or drop a source.
    ...citedSources(originalAnswerText(block), block.result?.sources ?? []).map((s) => ({ key: s.tableId, label: sourceCitation(s), url: s.url })),
  ];

  const edited = isAnswerEdited(block);
  const editCount = countAnswerEdits(block);
  const versions = versionInfo(block);
  const notice = block.rerunNotice;

  const versionSwitch =
    versions.total > 1 && !running ? (
      <span className="inline-flex shrink-0 items-center gap-0.5 text-sm text-body" role="group" aria-label="Answers to this question">
        <ActionButton
          label={versions.prev !== undefined ? `Show answer ${versions.prev}` : "No earlier answer"}
          disabled={versions.prev === undefined}
          onClick={() => versions.prev !== undefined && update((b) => showAnswerVersion(b, versions.prev!))}
        >
          <ChevronLeft className="h-4 w-4" />
        </ActionButton>
        <span className="whitespace-nowrap tabular-nums">
          Answer {versions.n} of {versions.total}
        </span>
        <ActionButton
          label={versions.next !== undefined ? `Show answer ${versions.next}` : "No later answer"}
          disabled={versions.next === undefined}
          onClick={() => versions.next !== undefined && update((b) => showAnswerVersion(b, versions.next!))}
        >
          <ChevronRight className="h-4 w-4" />
        </ActionButton>
      </span>
    ) : null;

  const reassurance = "Re-running keeps this answer and your edits.";

  return (
    <div className="space-y-4">
      {editing ? (
        <div className="space-y-2">
          <Textarea
            value={draft}
            autoFocus
            onFocus={(e) => {
              // The caret at the end, where a rewording usually starts.
              const el = e.currentTarget;
              el.setSelectionRange(el.value.length, el.value.length);
            }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void run();
              if (e.key === "Escape" && block.result) {
                setDraft(block.question);
                setEditing(false);
              }
            }}
            rows={2}
            aria-label="Question"
            placeholder="What do you want to ask?"
            className="min-h-[64px] resize-y font-sans text-lg"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void run()}
              disabled={running || rerunning || draft.trim().length === 0}
              className={cn(MONO_BTN, "border-coral bg-coral text-white hover:bg-coral-active disabled:opacity-30")}
            >
              {block.result ? "Re-run as new answer" : "Ask"}
            </button>
            {block.result && draft.trim() && draft.trim() !== block.question && (
              <button
                type="button"
                onClick={() => {
                  update((b) => ({ ...b, question: draft.trim() }));
                  setEditing(false);
                }}
                className={cn(MONO_BTN, "border-ink bg-white text-ink hover:bg-ink hover:text-white")}
              >
                Save wording only
              </button>
            )}
            {(block.result || block.state === "error") && (
              <button
                type="button"
                onClick={() => {
                  setDraft(block.question);
                  setEditing(false);
                }}
                className={cn(SMALL_BTN, "text-xs text-muted")}
              >
                Cancel
              </button>
            )}
            <span className="hidden text-[11px] text-muted [@media(hover:hover)]:inline">
              {typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter
            </span>
          </div>
          {block.result && (
            <p className="text-xs text-muted">
              {reassurance} The reply is added beside it; “Save wording only” changes the heading and nothing else.
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <h2
            className={cn(
              "min-w-0 flex-1 basis-[16rem] font-sans",
              // Under a title that already says it: a subtitle, not a second headline.
              asSubtitle
                ? "text-base font-normal leading-snug text-muted md:text-lg"
                : "text-xl font-semibold leading-snug tracking-tight text-ink md:text-2xl",
            )}
          >
            <button
              type="button"
              data-edit-trigger
              disabled={running}
              onClick={() => setEditing(true)}
              title={running ? undefined : "Edit the question"}
              className="-mx-1.5 w-[calc(100%+0.75rem)] cursor-text px-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-default [@media(hover:hover)]:hover:bg-surface-soft/70 [@media(hover:hover)]:disabled:hover:bg-transparent"
            >
              {block.question || "Untitled question"}
            </button>
          </h2>
          {versionSwitch}
        </div>
      )}

      {running && (
        <div className="space-y-3">
          <p className="inline-flex flex-wrap items-center gap-2 text-sm text-muted" role="status">
            <Loader2 className="h-4 w-4 animate-spin" />
            {progress || "Finding the data…"}
            {(block.versions?.length ?? 0) > 0 && <span className="text-xs">· The earlier answer is kept.</span>}
          </p>
          {assistantText && <Answer text={assistantText} />}
        </div>
      )}

      {block.state === "done" && block.result && notice && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-l-2 border-navy bg-surface-soft/60 px-3 py-2 text-sm text-ink">
          {notice.kind === "new" ? (
            <>
              <span>
                <span className="font-medium">New answer</span> · your earlier answer is kept
              </span>
              <button
                type="button"
                onClick={() => update((b) => showAnswerVersion(b, notice.previous))}
                className={cn(SMALL_BTN, "font-medium text-navy underline decoration-coral/40 underline-offset-2")}
              >
                Go back
              </button>
            </>
          ) : (
            <>
              <span>
                <span className="font-medium">Same answer as before</span> · nothing was added
              </span>
              <button
                type="button"
                onClick={() => {
                  update(clearRerunNotice, { history: false });
                  setEditing(true);
                }}
                className={cn(SMALL_BTN, "font-medium text-navy underline decoration-coral/40 underline-offset-2")}
              >
                Ask differently…
              </button>
            </>
          )}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => update(clearRerunNotice, { history: false })}
            className={cn(SMALL_BTN, "ml-auto text-muted")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {block.state === "done" && block.result && (
        <div className="space-y-3">
          {editHint && (
            <p className="inline-flex items-center gap-1.5 text-xs text-muted">
              <Pencil className="h-3.5 w-3.5" aria-hidden /> {editHint} any sentence or number to edit
            </p>
          )}
          {sourceDraft !== null ? (
            <div className="space-y-1.5">
              <Textarea
                autoFocus
                value={sourceDraft}
                aria-label="Answer source (Markdown)"
                onChange={(e) => setSourceDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setSourceDraft(null);
                  }
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    if (sourceDraft !== answerText(block)) {
                      update((b) => clearRerunNotice(withAnswerText(b, sourceDraft)));
                      onAnswerEdited();
                    }
                    setSourceDraft(null);
                  }
                }}
                rows={Math.min(24, Math.max(6, sourceDraft.split("\n").length + 1))}
                className="resize-y font-mono text-[13px] leading-relaxed"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (sourceDraft !== answerText(block)) {
                      update((b) => clearRerunNotice(withAnswerText(b, sourceDraft)));
                      onAnswerEdited();
                    }
                    setSourceDraft(null);
                  }}
                  className={cn(MONO_BTN, "border-ink bg-ink text-white hover:bg-white hover:text-ink")}
                >
                  Save
                </button>
                <button type="button" onClick={() => setSourceDraft(null)} className={cn(SMALL_BTN, "text-xs text-muted")}>
                  Cancel
                </button>
                <span className="text-[11px] text-muted">Markdown source · the answer as returned is kept</span>
              </div>
            </div>
          ) : (
            (block.result.assistantText || edited) && (
              <EditableAnswer
                text={answerText(block)}
                original={originalAnswerText(block)}
                hidden={block.hiddenChunks}
                onChange={(next, remap) => {
                  update((b) => {
                    const edited = withAnswerText(b, next);
                    return clearRerunNotice(remap ? remapHidden(edited, remap.from, remap.to) : edited);
                  });
                  onAnswerEdited();
                }}
                onToggleHidden={(i, src) => {
                  const hiding = !(block.hiddenChunks ?? []).includes(src.trim());
                  update((b) => toggleChunkHidden(b, src));
                  if (hiding) undoToast("Kept out of the export");
                }}
                onRemoveChunk={(i, src, kind) => {
                  update((b) => removeAnswerChunk(b, i, src));
                  undoToast(kind === "table" ? "Table deleted from the answer" : "Paragraph deleted from the answer");
                }}
                onSource={() => setSourceDraft(answerText(block))}
                onChartTable={(id) => onAddChart(block.id, id)}
              />
            )
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
            {edited && (
              <span className="inline-flex items-center gap-1.5">
                <span className="label-caps border border-ink/60 px-1.5 py-0.5 text-[10px] text-ink">Edited</span>
                {/* A copy of a shared notebook has no original to go back to,
                    only the edits made since it was copied. */}
                {block.editedText !== undefined && (
                <button
                  type="button"
                  onClick={() => {
                    update(restoreOriginalAnswer);
                    undoToast(`Original answer restored · ${editCount} edit${editCount === 1 ? "" : "s"} discarded`);
                  }}
                  className={cn(SMALL_BTN, "underline decoration-hairline underline-offset-2")}
                >
                  Restore original (discards {editCount} edit{editCount === 1 ? "" : "s"})
                </button>
                )}
              </span>
            )}
            {cited.length > 0 && (
              <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                Sources:
                {cited.map((c) => (
                  <a
                    key={c.key}
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={c.label}
                    className="inline-block max-w-full truncate border sm:max-w-[22rem] border-hairline px-2 py-0.5 text-[11px] text-body hover:border-ink/30 hover:text-ink"
                  >
                    {c.label}
                  </a>
                ))}
              </span>
            )}
            {(block.result.packageIds?.length ?? 0) > 0 && (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                Datasets:
                {block.result.packageIds?.map((p) => <DatasetChip key={p} packageId={p} title={titles[p]} />)}
              </span>
            )}
            <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
              {sourceDraft === null && (
                <button type="button" onClick={() => setSourceDraft(answerText(block))} className={SMALL_BTN} title="Edit the answer as Markdown">
                  <Code2 className="h-3.5 w-3.5" /> Edit source
                </button>
              )}
              <span className="inline-flex flex-wrap items-center gap-x-1.5">
                <button
                  type="button"
                  disabled={rerunning}
                  onClick={() => void run(block.question)}
                  className={cn(SMALL_BTN, "disabled:opacity-40")}
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", rerunning && "animate-spin")} /> Re-run as new answer
                </button>
                <span className="text-[11px] text-muted">{reassurance}</span>
              </span>
              {(rows.length > 0 || block.result.sql) && (
                <button
                  type="button"
                  aria-expanded={showData}
                  onClick={() => setShowData((v) => !v)}
                  className={SMALL_BTN}
                >
                  <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showData && "rotate-90")} />
                  {showData ? "Hide data" : `Data${datasets.length > 1 ? ` (${datasets.length} tables)` : rows.length ? ` (${rows.length} rows)` : ""}`}
                </button>
              )}
              {chartable && (
                <button
                  type="button"
                  onClick={() => onAddChart(block.id, datasets.at(-1)?.id)}
                  className={SMALL_BTN}
                >
                  <ChartIcon className="h-3.5 w-3.5" /> Add chart
                </button>
              )}
            </span>
          </div>

          {rerunning && (
            <div className="space-y-2 border-l-2 border-hairline pl-3">
              <p className="inline-flex flex-wrap items-center gap-2 text-sm text-muted" role="status">
                <Loader2 className="h-4 w-4 animate-spin" />
                Asking again{rerun.question !== block.question ? `: “${truncate(rerun.question, 80)}”` : ""} ·{" "}
                {progress || "finding the data…"}
              </p>
              <p className="text-xs text-muted">The answer above stays as it is. The reply will appear here.</p>
            </div>
          )}

          {rerun?.state === "error" && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-l-2 border-error/50 bg-error/5 px-3 py-2 text-sm text-ink" role="alert">
              <span>
                {readableRunError(rerun.errorMessage) === INTERRUPTED_MESSAGE
                  ? "Asking again was interrupted"
                  : `Asking again failed: ${readableRunError(rerun.errorMessage)}`}{" "}
                · the answer above is unchanged
              </span>
              <button type="button" onClick={() => void run(rerun.question)} className={cn(SMALL_BTN, "font-medium text-error underline")}>
                Try again
              </button>
              <button type="button" onClick={() => update(dismissRerun, { history: false })} className={cn(SMALL_BTN, "text-muted")}>
                Dismiss
              </button>
            </div>
          )}

          {rerun?.state === "done" && rerun.result && (
            <ProposedAnswer
              question={rerun.question}
              current={answerText(block)}
              proposed={rerun.result.assistantText}
              questionChanged={rerun.question !== block.question}
              comparing={comparing}
              onCompare={() => setComparing((v) => !v)}
              onUse={() => {
                update(acceptProposal);
                setComparing(false);
                undoToast("Using the new answer. Your edited answer is kept.");
              }}
              onDismiss={() => {
                update(dismissRerun);
                setComparing(false);
                undoToast("New answer dismissed");
              }}
            />
          )}

          {showData && (
            <div className="space-y-4">
              {datasets.length > 1
                ? datasets.map((d) => (
                    <div key={d.id} className="space-y-1.5">
                      <div className="flex items-baseline justify-between gap-3">
                        <p className="text-xs font-medium text-body">
                          {d.title}
                          {d.label && <span className="font-normal text-muted"> · {d.label}</span>}
                        </p>
                        <AddChartLink onClick={() => onAddChart(block.id, d.id)} />
                      </div>
                      <RowsTable rows={d.rows} maxRows={200} totals />
                    </div>
                  ))
                : rows.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex justify-end">
                        <AddChartLink onClick={() => onAddChart(block.id, datasets[0]?.id)} />
                      </div>
                      <RowsTable rows={rows} maxRows={200} totals />
                    </div>
                  )}
              {block.result.sql && <SqlBlock sql={block.result.sql} status="accepted" />}
            </div>
          )}
        </div>
      )}

      {block.state === "error" && (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-error/30 bg-error/5 px-4 py-3 text-sm text-ink" role="alert">
          <span>
            {readableRunError(block.errorMessage) === INTERRUPTED_MESSAGE ? (
              <>This run was interrupted before it finished.</>
            ) : (
              <span className="text-error">{readableRunError(block.errorMessage)}</span>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center gap-2 text-muted">
            {(block.versions?.length ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => {
                  const last = block.versions?.[block.versions.length - 1];
                  if (last) update((b) => showAnswerVersion(b, last.n));
                }}
                className={cn(SMALL_BTN, "text-xs text-ink underline")}
              >
                Show the earlier answer
              </button>
            )}
            <button type="button" onClick={() => void run(block.question)} className={cn(MONO_BTN, "border-error bg-white text-error hover:bg-error hover:text-white")}>
              Try again
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * A re-run's reply to an edited answer, waiting under it: the reader's
 * answer stays on screen until they choose this one.
 */
function ProposedAnswer({
  question,
  current,
  proposed,
  questionChanged,
  comparing,
  onCompare,
  onUse,
  onDismiss,
}: {
  question: string;
  current: string;
  proposed: string;
  questionChanged: boolean;
  comparing: boolean;
  onCompare: () => void;
  onUse: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="border border-navy/40 bg-surface-soft/40" role="region" aria-label="Proposed answer">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-hairline px-3 py-2">
        <p className="min-w-0 flex-1 basis-[16rem] text-sm text-ink">
          <span className="font-medium">Proposed answer</span>
          <span className="text-muted"> · from asking again{questionChanged ? `: “${truncate(question, 80)}”` : ""}. Your edited answer above is unchanged.</span>
        </p>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <button type="button" aria-pressed={comparing} onClick={onCompare} className={cn(MONO_BTN, "border-ink/40 bg-white text-ink hover:border-ink")}>
            {comparing ? "Hide comparison" : "Compare"}
          </button>
          <button type="button" onClick={onUse} className={cn(MONO_BTN, "border-ink bg-ink text-white hover:bg-white hover:text-ink")}>
            Use this one
          </button>
          <button type="button" onClick={onDismiss} className={cn(MONO_BTN, "border-transparent bg-transparent text-muted hover:text-ink")}>
            Dismiss
          </button>
        </span>
      </div>
      {comparing ? (
        <div className="grid gap-4 px-3 py-3 md:grid-cols-2">
          <div className="min-w-0">
            <p className="label-caps mb-1 text-[10px] text-muted">Yours (with edits)</p>
            <Answer text={current} />
          </div>
          <div className="min-w-0 md:border-l md:border-hairline md:pl-4">
            <p className="label-caps mb-1 text-[10px] text-muted">Proposed</p>
            <Answer text={proposed} />
          </div>
        </div>
      ) : (
        <div className="max-h-64 overflow-hidden px-3 py-3 [mask-image:linear-gradient(to_bottom,black_75%,transparent)]">
          <Answer text={proposed} />
        </div>
      )}
    </div>
  );
}

function AddChartLink({ onClick, label = "Add chart" }: { onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex shrink-0 items-center gap-1 border border-hairline bg-white px-2 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-ink hover:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
    >
      <ChartIcon className="h-3 w-3" /> {label}
    </button>
  );
}

function Answer({ text, onChartTable }: { text: string; onChartTable?: (datasetId: string) => void }) {
  // Tables with a number in them can be charted; markdown renders them in
  // the same order `parseMarkdownTables` reads them.
  // Keyed by the line the table starts on, which remark reports on each
  // node: a render counter would drift under React's double render.
  const chartableByLine = React.useMemo(() => {
    const out = new Map<number, number>();
    parseMarkdownTables(text).forEach((t, i) => {
      if (t.line && answerTableDataset(t, i, undefined)) out.set(t.line, i);
    });
    return out;
  }, [text]);
  return (
    <div className="prose-body text-[15px] leading-relaxed text-body [&_table]:my-3 [&_table]:w-full [&_table]:text-sm [&_td]:border-b [&_td]:border-hairline [&_td]:py-1 [&_td]:pr-3 [&_th]:border-b [&_th]:border-ink/60 [&_th]:py-1 [&_th]:pr-3 [&_th]:text-left [&_th]:font-medium">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: MarkdownLink,
          // Wide tables scroll inside the sheet instead of past its edge.
          table: ({ children, node }) => {
            const i = chartableByLine.get(node?.position?.start.line ?? -1);
            return (
              <div className="my-3">
                <div className="-mx-1 overflow-x-auto px-1">
                  <table className="!my-0">{children}</table>
                </div>
                {onChartTable && i !== undefined && (
                  <div className="mt-1.5 flex justify-end">
                    <AddChartLink label="Chart this table" onClick={() => onChartTable(`answer:${i}`)} />
                  </div>
                )}
              </div>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
