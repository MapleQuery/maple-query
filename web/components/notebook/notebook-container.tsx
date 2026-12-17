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
  Trash2,
  Undo2,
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
import { exportNotebookAsMarkdown } from "./export";
import { exportNotebookAsDocx } from "./export-docx";
import { exportNotebookAsPdf } from "./export-pdf";
import { buildReport } from "@/lib/report";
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
  chartableSources,
  hiddenBlockCount,
  migrateInlineCharts,
  notebookTables,
  type NotebookTable,
} from "@/lib/notebook";
import { defaultChartOverrides } from "@/lib/chart-plan";
import { answerTableDataset, parseMarkdownTables } from "@/lib/answer-tables";
import { NOTEBOOK_FIRST } from "@/lib/workspace";
import { downloadBlob } from "./download";
import { citedSources, sourceCitation } from "@/lib/turn-to-block";
import {
  answerText,
  beginRerun,
  isAnswerEdited,
  originalAnswerText,
  restoreOriginalAnswer,
  showAnswerVersion,
  versionInfo,
  withAnswerText,
} from "@/lib/answer-edit";
import { EditableAnswer } from "./editable-answer";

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

const MAX_HISTORY = 100;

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

export function NotebookContainer({ notebookId }: NotebookContainerProps) {
  const router = useRouter();
  const toast = useToast();
  const [nb, setNb] = React.useState<StoredNotebook | null>(null);
  const nbRef = React.useRef<StoredNotebook | null>(null);
  const [index, setIndex] = React.useState(notebooks.list());
  const [titleEditing, setTitleEditing] = React.useState(false);
  const [titleDraft, setTitleDraft] = React.useState("");

  // Undo: snapshots of the whole notebook. A notebook is small (rows are
  // shared by reference between snapshots), and whole-document undo is
  // the one model that is obviously right for every kind of edit.
  const past = React.useRef<StoredNotebook[]>([]);
  const future = React.useRef<StoredNotebook[]>([]);
  const lastCoalesce = React.useRef<{ key: string; at: number } | null>(null);
  const [history, setHistory] = React.useState({ canUndo: false, canRedo: false });

  React.useEffect(() => {
    const stored = notebooks.load(notebookId);
    // Notebooks live in localStorage, which only exists after mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIndex(notebooks.list());
    past.current = [];
    future.current = [];
    let next: StoredNotebook;
    if (stored) {
      // Charts used to be a field on a query block. Converting on load
      // keeps every saved notebook readable without a stored version;
      // written back only when it changed something, and without
      // touching "last edited".
      const migrated = migrateInlineCharts(stored);
      if (migrated !== stored) notebooks.save(migrated);
      next = settleInterruptedRuns(migrated);
    } else {
      const now = new Date().toISOString();
      next = { id: notebookId, title: "Untitled notebook", createdAt: now, updatedAt: now, blocks: [] };
    }
    nbRef.current = next;
    setNb(next);
    setHistory({ canUndo: false, canRedo: false });
  }, [notebookId]);

  const commit = React.useCallback((next: StoredNotebook, opts: CommitOptions = {}) => {
    const prev = nbRef.current;
    if (prev && opts.history !== false) {
      const now = Date.now();
      const same =
        opts.coalesce && lastCoalesce.current?.key === opts.coalesce && now - lastCoalesce.current.at < 1000;
      if (!same) {
        past.current = [...past.current.slice(-(MAX_HISTORY - 1)), prev];
        future.current = [];
      }
      lastCoalesce.current = opts.coalesce ? { key: opts.coalesce, at: now } : null;
    }
    const stamped = { ...next, updatedAt: new Date().toISOString() };
    nbRef.current = stamped;
    setNb(stamped);
    notebooks.save(stamped);
    setIndex(notebooks.list());
    setHistory({ canUndo: past.current.length > 0, canRedo: future.current.length > 0 });
  }, []);

  const undo = React.useCallback(() => {
    const prev = past.current.pop();
    const cur = nbRef.current;
    if (!prev || !cur) return;
    future.current.push(cur);
    lastCoalesce.current = null;
    commit(prev, { history: false });
  }, [commit]);

  const redo = React.useCallback(() => {
    const next = future.current.pop();
    const cur = nbRef.current;
    if (!next || !cur) return;
    past.current.push(cur);
    lastCoalesce.current = null;
    commit(next, { history: false });
  }, [commit]);

  // ⌘Z / ⇧⌘Z (Ctrl on other platforms) — except inside a text field,
  // where the browser's own undo for that field is what people expect.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z" || isEditable(e.target)) return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [undo, redo]);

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
      cur.blocks.length === 0 && cur.title === "Untitled notebook" ? shortTitle(question.trim()) : cur.title;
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

  /** The chart just added by hand: it opens with its editor. */
  const [justAddedChart, setJustAddedChart] = React.useState<string | null>(null);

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
    const source = cur.blocks[src];
    const dataset = source.type === "query" ? chartDataset(source, datasetId) : null;
    const overrides = dataset ? defaultChartOverrides(dataset) : undefined;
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
    const title = cur.blocks.length === 0 && cur.title === "Untitled notebook" ? convo.title : cur.title;
    commit({
      ...cur,
      title,
      source: cur.source ?? { conversationId, title: convo.title },
      blocks: [...cur.blocks, ...turns.flatMap(blocksFromTurn)],
    });
    if (!convo.notebookId) conversations.save({ ...convo, notebookId: cur.id });
    toast.show(`Imported ${turns.length} answer${turns.length === 1 ? "" : "s"}`, "success");
  };

  const removeBlock = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    setBlocks(cur.blocks.filter((b) => b.id !== blockId));
    toast.show("Block removed. Undo with ⌘Z.", "info");
  };

  /** A copy of the block just below it. A question keeps its answer,
   * edits and versions; a chart keeps its source and settings. */
  const duplicateBlock = (blockId: string) => {
    const cur = nbRef.current;
    if (!cur) return;
    const idx = cur.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1) return;
    const original = cur.blocks[idx];
    const copy: StoredNotebookBlock =
      original.type === "query"
        ? {
            ...original,
            id: uuid(),
            conversationId: uuid(),
            autoRun: undefined,
            // A copy of a question mid-run has no stream feeding it.
            ...(original.state === "running" ? { state: "idle" as const } : {}),
          }
        : { ...original, id: uuid() };
    const blocks = [...cur.blocks];
    blocks.splice(idx + 1, 0, copy);
    setBlocks(blocks);
    requestAnimationFrame(() => document.getElementById(`block-${copy.id}`)?.focus());
  };

  const moveBlockTo = (blockId: string, target: number) => {
    const cur = nbRef.current;
    if (!cur) return;
    const idx = cur.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1 || target < 0 || target >= cur.blocks.length || target === idx) return;
    const blocks = [...cur.blocks];
    const [moved] = blocks.splice(idx, 1);
    blocks.splice(target, 0, moved);
    setBlocks(blocks);
    // Keep keyboard focus on the block that moved.
    requestAnimationFrame(() => document.getElementById(`block-${blockId}`)?.focus());
  };

  const handleDeleteNotebook = (id: string) => {
    notebooks.remove(id);
    setIndex(notebooks.list());
    if (id === notebookId) router.push(`/notebook/${uuid()}`);
  };

  const exportAs = async (format: "md" | "pdf" | "docx") => {
    const cur = nbRef.current;
    if (!cur) return;
    try {
      if (format === "md") {
        downloadBlob(new Blob([exportNotebookAsMarkdown(cur, getCachedDatasetTitles())], { type: "text/markdown" }), cur.title, "md");
      } else {
        const report = buildReport(cur, getCachedDatasetTitles());
        const blob = format === "pdf" ? await exportNotebookAsPdf(report) : await exportNotebookAsDocx(report);
        downloadBlob(blob, cur.title, format);
      }
      toast.show(`Downloaded ${format === "md" ? "Markdown" : format === "pdf" ? "PDF" : "Word"} export`, "success");
    } catch {
      toast.show(`Could not build the ${format === "pdf" ? "PDF" : format === "docx" ? "Word document" : "Markdown"}`, "error");
    }
  };

  // Drag to reorder, by the handle. Keyboard: Alt+↑ / Alt+↓ on a block.
  const [dragId, setDragId] = React.useState<string | null>(null);
  const [dropAt, setDropAt] = React.useState<number | null>(null);

  if (!nb) return null;

  const hiddenCount = hiddenBlockCount(nb);
  const exportableCount = nb.blocks.length - hiddenCount;
  const tables = notebookTables(nb.blocks);
  const canChart = tables.length > 0;
  const mod = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

  return (
    <div className="flex h-[calc(100vh-4rem)] min-h-0">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-hairline bg-surface-soft/50 lg:flex">
        <div className="p-3">
          <Link
            href={`/notebook/${uuid()}`}
            className="flex w-full items-center justify-center gap-2 border border-ink bg-white px-3 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
          >
            <Plus className="h-3.5 w-3.5" /> New notebook
          </Link>
        </div>
        <div className="flex-1 overflow-y-auto px-2 pb-3">
          <p className="label-caps mb-1 px-2 text-[10px] text-muted">Notebooks</p>
          {index.length === 0 ? (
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
                    onClick={() => handleDeleteNotebook(entry.id)}
                    className="p-1 text-muted opacity-0 hover:text-error focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={`Delete notebook ${entry.title}`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {/* Sticky document bar: undo, export. */}
        <div className="sticky top-0 z-20 border-b border-hairline bg-canvas/90 backdrop-blur">
          <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-4 py-2 md:px-6">
            <p className="label-caps min-w-0 flex-1 truncate text-[10px] text-muted">
              {nb.blocks.length} block{nb.blocks.length === 1 ? "" : "s"}
              {hiddenCount > 0 && ` · ${hiddenCount} not exported`}
              <span className="hidden sm:inline"> · edited {new Date(nb.updatedAt).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })}</span>
            </p>
            <IconButton label={`Undo (${mod}Z)`} disabled={!history.canUndo} onClick={undo} keys="Meta+Z">
              <Undo2 className="h-4 w-4" />
            </IconButton>
            <IconButton label={`Redo (${mod}⇧Z)`} disabled={!history.canRedo} onClick={redo} keys="Meta+Shift+Z">
              <Redo2 className="h-4 w-4" />
            </IconButton>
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
                  onBlur={() => {
                    setTitleEditing(false);
                    if (titleDraft.trim() && titleDraft !== nb.title) commit({ ...nb, title: titleDraft.trim() });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    if (e.key === "Escape") {
                      setTitleDraft(nb.title);
                      setTitleEditing(false);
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
                {nb.blocks.map((b, i) => (
                  <React.Fragment key={b.id}>
                    <BlockInsert
                      onAdd={(kind) => addBlock(kind, i)}
                      tables={tables}
                      onAddChart={(t) => addChart(t.sourceBlockId, t.datasetId, i)}
                      canChart={canChart}
                      active={dragId !== null && dropAt === i}
                    />
                    <NotebookBlock
                      block={b}
                      blocks={nb.blocks}
                      index={i}
                      count={nb.blocks.length}
                      dragging={dragId === b.id}
                      onMove={(target) => moveBlockTo(b.id, target)}
                      onRemove={() => removeBlock(b.id)}
                      onDuplicate={() => duplicateBlock(b.id)}
                      onToggleHidden={() => updateBlock(b.id, (x) => ({ ...x, hidden: !x.hidden }))}
                      onUpdate={updateBlock}
                      onAddChart={(id, ds) => addChart(id, ds)}
                      startEditing={b.id === justAddedChart}
                      onRunFinished={onRunFinished}
                      onDragStart={() => setDragId(b.id)}
                      onDragEnd={() => {
                        if (dragId && dropAt !== null) {
                          const from = nb.blocks.findIndex((x) => x.id === dragId);
                          moveBlockTo(dragId, dropAt > from ? dropAt - 1 : dropAt);
                        }
                        setDragId(null);
                        setDropAt(null);
                      }}
                      onDragOverHalf={(after) => dragId && setDropAt(after ? i + 1 : i)}
                    />
                  </React.Fragment>
                ))}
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

          {NOTEBOOK_FIRST && nb.blocks.length > 0 && <AskBar onAsk={ask} />}
        </div>
      </div>
    </div>
  );
}

/**
 * A run cut off by a reload has no stream left to finish it. Shown as
 * an error (with its earlier answers one click away) rather than a
 * spinner that never stops. Not written back: the next edit saves it.
 */
function settleInterruptedRuns(nb: StoredNotebook): StoredNotebook {
  if (!nb.blocks.some((b) => b.type === "query" && b.state === "running")) return nb;
  return {
    ...nb,
    blocks: nb.blocks.map((b) =>
      b.type === "query" && b.state === "running"
        ? { ...b, state: "error", errorMessage: "This run was interrupted before it finished." }
        : b,
    ),
  };
}

/** A question as a notebook title: whole words, at most ~60 characters. */
function shortTitle(q: string): string {
  if (q.length <= 64) return q;
  const cut = q.slice(0, 60);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 60).replace(/[,;:]$/, "")}…`;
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
      className=" p-2 text-muted hover:bg-white hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-30 disabled:hover:bg-transparent"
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

function NotebookBlock({
  block,
  blocks,
  index,
  count,
  dragging,
  onMove,
  onRemove,
  onDuplicate,
  onToggleHidden,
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
  dragging: boolean;
  onMove: (target: number) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onToggleHidden: () => void;
  onUpdate: UpdateBlock;
  onAddChart: (sourceBlockId: string, datasetId?: string) => void;
  startEditing: boolean;
  onRunFinished: (blockId: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverHalf: (after: boolean) => void;
}) {
  const label = block.type === "chart" ? "Chart" : block.type === "prose" ? "Text" : "Question";
  // On a touch screen there is no hover, so a block's controls appear
  // when it is tapped and go away when something else is. Showing every
  // block's controls at once made a phone notebook mostly knobs and gaps.
  const ref = React.useRef<HTMLElement>(null);
  const [active, setActive] = React.useState(false);
  React.useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setActive(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [active]);
  return (
    <section
      ref={ref}
      onPointerDown={() => setActive(true)}
      id={`block-${block.id}`}
      tabIndex={-1}
      aria-label={`${label} block ${index + 1} of ${count}`}
      onKeyDown={(e) => {
        // Alt+↑/↓ moves the block; works from any control inside it
        // except text fields, where Alt+arrows move the caret.
        if (!e.altKey || isEditable(e.target)) return;
        if (e.key === "ArrowUp") {
          e.preventDefault();
          onMove(index - 1);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          onMove(index + 1);
        }
      }}
      onDragOver={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onDragOverHalf(e.clientY > rect.top + rect.height / 2);
      }}
      className={cn(
        "group relative -mx-3 px-3 py-3 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-navy sm:-mx-5 sm:px-5",
        "hover:bg-surface-soft/30 focus-within:bg-surface-soft/30",
        block.hidden && "border border-dashed border-hairline",
        dragging && "opacity-40",
        active && "is-active",
      )}
    >
      <div className="absolute -top-3 right-2 z-10 flex opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 group-[.is-active]:opacity-100">
        <div className="flex items-center gap-0.5 border border-hairline bg-white p-0.5 shadow-sm">
          <span
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", block.id);
              onDragStart();
            }}
            onDragEnd={onDragEnd}
            title="Drag to move (or Alt+↑ / Alt+↓)"
            className="cursor-grab p-1 text-muted hover:bg-surface-soft hover:text-ink active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
          <ActionButton label="Move up (Alt+↑)" disabled={index === 0} onClick={() => onMove(index - 1)}>
            <ArrowUp className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton label="Move down (Alt+↓)" disabled={index === count - 1} onClick={() => onMove(index + 1)}>
            <ArrowDown className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton
            label={block.hidden ? "Include in the export" : "Keep out of the export"}
            pressed={Boolean(block.hidden)}
            onClick={onToggleHidden}
          >
            {block.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </ActionButton>
          <ActionButton label="Duplicate block" onClick={onDuplicate}>
            <Copy className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton label="Remove block" onClick={onRemove} danger>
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
            onChangeOverrides={(overrides, opts) =>
              onUpdate(block.id, (b) => (b.type === "chart" ? { ...b, overrides } : b), opts)
            }
            startEditing={startEditing}
          />
        ) : (
          <QueryBlock
            block={block}
            onUpdate={onUpdate}
            onAddChart={onAddChart}
            onRunFinished={onRunFinished}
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
        " p-1 text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-30",
        danger ? "hover:bg-error/10 hover:text-error" : "hover:bg-surface-soft hover:text-ink",
        pressed && "text-navy",
      )}
    >
      {children}
    </button>
  );
}

function ProseBlock({ block, onUpdate }: { block: StoredNotebookBlockProse; onUpdate: UpdateBlock }) {
  const [editing, setEditing] = React.useState(block.markdown === "");
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = React.useState<Selection>({ start: 0, end: 0 });

  const trackSelection = () => {
    const el = textareaRef.current;
    if (!el) return;
    setSelection({ start: el.selectionStart, end: el.selectionEnd });
  };

  // A toolbar edit rewrites the whole string, so the caret is put back
  // deliberately after React commits the new value.
  const applyEdit = (result: EditResult) => {
    onUpdate(block.id, (b) => (b.type === "prose" ? { ...b, markdown: result.markdown } : b));
    setSelection(result.selection);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(result.selection.start, result.selection.end);
    });
  };

  return editing ? (
    <div>
      <ProseToolbar markdown={block.markdown} selection={selection} onApply={applyEdit} />
      <Textarea
        ref={textareaRef}
        autoFocus
        value={block.markdown}
        onChange={(e) => {
          onUpdate(block.id, (b) => (b.type === "prose" ? { ...b, markdown: e.target.value } : b), {
            coalesce: `prose:${block.id}`,
          });
          trackSelection();
        }}
        onSelect={trackSelection}
        onKeyUp={trackSelection}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        onClick={trackSelection}
        // Leave edit mode only when focus lands outside the block —
        // clicking a toolbar button must not close the editor.
        onBlur={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && e.currentTarget.closest("section")?.contains(next)) return;
          setEditing(false);
        }}
        rows={5}
        placeholder="Write in Markdown…"
        className="min-h-[110px] resize-y text-[15px] leading-relaxed"
      />
    </div>
  ) : (
    <button type="button" onClick={() => setEditing(true)} className="prose-body block w-full text-left text-[15px] leading-relaxed text-body">
      {block.markdown.trim() ? (
        <ReactMarkdown remarkPlugins={proseRemarkPlugins} rehypePlugins={proseRehypePlugins} components={proseComponents}>
          {block.markdown}
        </ReactMarkdown>
      ) : (
        <span className="text-muted">Empty text block. Click to write.</span>
      )}
    </button>
  );
}

function QueryBlock({
  block,
  onUpdate,
  onAddChart,
  onRunFinished,
}: {
  block: StoredNotebookBlockQuery;
  onUpdate: UpdateBlock;
  onAddChart: (sourceBlockId: string, datasetId?: string) => void;
  onRunFinished: (blockId: string) => void;
}) {
  const [draft, setDraft] = React.useState(block.question);
  const [editing, setEditing] = React.useState(!block.result && block.state !== "running" && !block.autoRun);
  const [assistantText, setAssistantText] = React.useState("");
  const [progress, setProgress] = React.useState("");
  const [showData, setShowData] = React.useState(false);

  React.useEffect(() => setDraft(block.question), [block.question]);

  const rows = block.result?.rows ?? [];
  const chartable = rows.length >= 2 && Object.keys(rows[0] ?? {}).length >= 2;

  const titleIds = block.result?.packageIds;
  const referencedIds = React.useMemo(() => titleIds ?? [], [titleIds]);
  const titles = useDatasetTitles(referencedIds, block.result?.packageTitles);

  const run = async (questionArg?: string) => {
    const question = (questionArg ?? draft).trim();
    if (!question) return;
    setEditing(false);
    setAssistantText("");
    setProgress("");
    let sql = "";
    let result = EMPTY_RESULT_ROWS;
    const pkgTitles: Record<string, string> = {};
    let localAssistantText = "";
    const sources: StoredSource[] = [];
    const frames: SourceFrame[] = [];
    const sqlFrames: SqlFrame[] = [];

    // Re-running keeps the answer on screen, with its edits, as an
    // earlier version (`beginRerun`), and is one undo step: undo puts the
    // answer back exactly as it was. A first run (nothing to keep) is not
    // a step, unless the question changed. The run's progress and result
    // are never steps: undoing to "running" would strand the block.
    const keepsAnswer = Boolean(block.result) || question !== block.question;
    onUpdate(block.id, (b) => (b.type === "query" ? beginRerun(b, question) : b), keepsAnswer ? undefined : { history: false });
    // Only the run that is still current may write its result: after an
    // undo mid-run the block is no longer running, and the late answer
    // must not land on top of the restored one.
    const settle = (patch: (b: StoredNotebookBlockQuery) => StoredNotebookBlockQuery): boolean => {
      let applied = false;
      onUpdate(
        block.id,
        (b) => {
          if (b.type !== "query" || b.state !== "running") return b;
          applied = true;
          return patch(b);
        },
        { history: false },
      );
      return applied;
    };

    try {
      await streamChat(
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
                setProgress(event.payload.label);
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
                setAssistantText(localAssistantText);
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
            const applied = settle((b) => ({
              ...b,
              state: "done",
              result: {
                assistantText: localAssistantText,
                sql,
                rows: last?.rows ?? result.rows,
                packageIds,
                packageTitles,
                sources,
                datasets,
              },
            }));
            if (applied) onRunFinished(block.id);
          },
          onError: (err) => {
            settle((b) => ({ ...b, state: "error", errorMessage: err.message }));
          },
        },
        new AbortController().signal,
      );
    } catch (err) {
      settle((b) => ({ ...b, state: "error", errorMessage: (err as Error).message }));
    }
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
  const datasets = block.result?.datasets ?? [];
  const cited = [
    // From the answer as returned: an edit cannot add or drop a source.
    ...citedSources(originalAnswerText(block), block.result?.sources ?? []).map((s) => ({ key: s.tableId, label: sourceCitation(s), url: s.url })),
  ];

  const edited = isAnswerEdited(block);
  const versions = versionInfo(block);
  const update = (patch: (b: StoredNotebookBlockQuery) => StoredNotebookBlockQuery) =>
    onUpdate(block.id, (b) => (b.type === "query" ? patch(b) : b));
  const versionSwitch =
    versions.total > 1 && !running ? (
      <span className="inline-flex items-center gap-0.5" aria-label="Answers to this question">
        <ActionButton label={`Show answer ${versions.prev ?? ""}`} disabled={versions.prev === undefined} onClick={() => versions.prev !== undefined && update((b) => showAnswerVersion(b, versions.prev!))}>
          <ChevronLeft className="h-3.5 w-3.5" />
        </ActionButton>
        <span className="label-caps text-[10px] text-muted">
          Answer {versions.n} of {versions.total}
        </span>
        <ActionButton label={`Show answer ${versions.next ?? ""}`} disabled={versions.next === undefined} onClick={() => versions.next !== undefined && update((b) => showAnswerVersion(b, versions.next!))}>
          <ChevronRight className="h-3.5 w-3.5" />
        </ActionButton>
      </span>
    ) : null;

  return (
    <div className="space-y-4">
      {editing ? (
        <div className="space-y-2">
          <Textarea
            value={draft}
            autoFocus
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
              disabled={running || draft.trim().length === 0}
              title={block.result ? "Asks again and adds the reply as a new answer. This one, with your edits, stays one click away." : undefined}
              className="inline-flex items-center gap-1.5 bg-coral px-3 py-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-white hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 disabled:opacity-30"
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
                title="Change the heading only; the answer stays as it is."
                className="border border-ink bg-white px-3 py-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
              >
                Save wording only
              </button>
            )}
            {block.result && (
              <button type="button" onClick={() => setEditing(false)} className="text-xs text-muted hover:text-ink">
                Cancel
              </button>
            )}
            <span className="text-[11px] text-muted">{typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter</span>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <h2 className="flex-1 font-sans text-xl font-semibold leading-snug tracking-tight text-ink md:text-2xl">
            <button
              type="button"
              disabled={running}
              onClick={() => setEditing(true)}
              title={running ? undefined : "Edit the question"}
              className="-mx-1.5 w-[calc(100%+0.75rem)] cursor-text px-1.5 text-left transition-colors hover:bg-surface-soft/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-default disabled:hover:bg-transparent"
            >
              {block.question || "Untitled question"}
            </button>
          </h2>
        </div>
      )}

      {running && (
        <div className="space-y-3">
          <p className="inline-flex flex-wrap items-center gap-2 text-sm text-muted" role="status">
            <Loader2 className="h-4 w-4 animate-spin" />
            {progress || "Finding the data…"}
            {(block.versions?.length ?? 0) > 0 && (
              <span className="text-xs">· The earlier answer is kept; switch back with the arrows once this finishes.</span>
            )}
          </p>
          {assistantText && <Answer text={assistantText} />}
        </div>
      )}

      {block.state === "done" && block.result && (
        <div className="space-y-3">
          {(block.result.assistantText || edited) && (
            <EditableAnswer
              text={answerText(block)}
              original={originalAnswerText(block)}
              onChange={(next) => update((b) => withAnswerText(b, next))}
              onChartTable={(id) => onAddChart(block.id, id)}
            />
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
            {edited && (
              <span className="inline-flex items-center gap-1.5" title="This answer was changed by hand. Sources are for the answer as returned.">
                <span className="label-caps border border-ink/60 px-1.5 py-0.5 text-[10px] text-ink">Edited</span>
                <button
                  type="button"
                  onClick={() => update(restoreOriginalAnswer)}
                  className="font-mono text-[10px] uppercase tracking-[0.08em] underline decoration-hairline underline-offset-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                >
                  Restore original
                </button>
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
            <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-2">
              {versionSwitch}
              <button
                type="button"
                onClick={() => void run(block.question)}
                title="Asks again and adds the reply as a new answer. This one, with your edits, stays one click away."
                className="inline-flex items-center gap-1 px-1 py-0.5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Re-run as new answer
              </button>
              {(rows.length > 0 || block.result.sql) && (
                <button
                  type="button"
                  aria-expanded={showData}
                  onClick={() => setShowData((v) => !v)}
                  className="inline-flex items-center gap-1 px-1 py-0.5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                >
                  <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showData && "rotate-90")} />
                  {showData ? "Hide data" : `Data${datasets.length > 1 ? ` (${datasets.length} tables)` : rows.length ? ` (${rows.length} rows)` : ""}`}
                </button>
              )}
              {chartable && (
                <button
                  type="button"
                  onClick={() => onAddChart(block.id, datasets.at(-1)?.id)}
                  className="inline-flex items-center gap-1 px-1 py-0.5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                >
                  <ChartIcon className="h-3.5 w-3.5" /> Add chart
                </button>
              )}
            </span>
          </div>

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
        <div className="flex items-start justify-between gap-3 border border-error/30 bg-error/5 px-4 py-3 text-sm text-error" role="alert">
          <span>{block.errorMessage ?? "The question could not be answered."}</span>
          <span className="inline-flex shrink-0 items-center gap-2 text-muted">
            {versionSwitch}
            <button type="button" onClick={() => void run(block.question)} className="text-xs text-error underline">
              Try again
            </button>
          </span>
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
