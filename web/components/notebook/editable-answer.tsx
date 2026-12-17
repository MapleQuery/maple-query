"use client";

/**
 * An answer in a notebook, editable where it stands: click into a
 * sentence or a table cell and type. There is no edit mode. Each run of
 * paragraphs, headings and lists is a rich editor (`rich-editable.tsx`:
 * Enter splits a paragraph, Backspace at the start joins it to the one
 * before, lists continue) and each table cell a plain-text one; leaving
 * writes the change back into the answer's Markdown as one undo step.
 * Esc cancels: the piece goes back to what it said when editing began.
 * Every paragraph, list or table can be kept out of the export or
 * deleted from the margin beside it.
 *
 * Only the piece that changed is rewritten (`lib/answer-edit.ts` splices
 * by source range), so an answer nobody touched is never marked as
 * edited, and a touched one changes nowhere but where it was touched.
 */

import * as React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { EyeOff, Trash2 } from "lucide-react";
import {
  answerChunks,
  inlineMarkdown,
  mergeChunkBackward,
  originalTableIndexes,
  parseTableChunk,
  replaceChunk,
  replaceTableCell,
  type AnswerChunk,
  type CellAlign,
} from "@/lib/answer-edit";
import { answerTableDataset, parseMarkdownTables } from "@/lib/answer-tables";
import { editSession, type EditSession } from "@/lib/edit-session";
import { remarkReadableMoney } from "@/lib/readable-money";
import { cn } from "@/lib/utils";
import { EDITABLE, placeCaret, RichEditable, visibleLength } from "./rich-editable";

const LINK_CLASS = "text-navy underline decoration-coral/45 decoration-1 underline-offset-[3px]";

const subscribeCoarse = (cb: () => void) => {
  const mq = window.matchMedia("(pointer: coarse)");
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

/** True on a touch-first device: say "Tap", not "Click"; no ⌘ hints. */
export function useCoarsePointer(): boolean {
  return React.useSyncExternalStore(
    subscribeCoarse,
    () => window.matchMedia("(pointer: coarse)").matches,
    () => false,
  );
}

/** Links inside an editable: a plain anchor (no client-side routing on a
 * click meant to place the caret); ⌘/Ctrl-click opens it. A tap places
 * the caret on a phone, so each link also carries a small ↗ that opens
 * it. The arrow is not part of the text (`data-md-skip`). */
function EditableLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  return (
    <>
      <a href={href} className={LINK_CLASS} title={`${href ?? ""} (⌘/Ctrl-click to open)`}>
        {children}
      </a>
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          contentEditable={false}
          data-md-skip=""
          aria-label="Open the source in a new tab"
          title="Open the source in a new tab"
          onClick={(e) => e.stopPropagation()}
          className="ml-0.5 inline-flex select-none items-center justify-center px-0.5 align-baseline text-[0.8em] text-navy !no-underline hover:text-coral [@media(pointer:coarse)]:-my-2 [@media(pointer:coarse)]:min-h-8 [@media(pointer:coarse)]:min-w-7"
        >
          ↗
        </a>
      )}
    </>
  );
}

const MD_COMPONENTS = { a: EditableLink };
const INLINE_COMPONENTS = { a: EditableLink, p: ({ children }: { children?: React.ReactNode }) => <>{children}</> };

function openLinkOnModifiedClick(e: React.MouseEvent) {
  const a = (e.target as HTMLElement).closest("a");
  if (!a || a.hasAttribute("data-md-skip")) return;
  e.preventDefault();
  if (e.metaKey || e.ctrlKey) window.open(a.href, "_blank", "noopener,noreferrer");
}

/**
 * One editing session of a table cell. The innerHTML when editing began
 * tells "visited" from "changed". Enter or leaving saves; Esc cancels,
 * by remounting the cell from its source (`key`), so the DOM React drew
 * is never patched by hand. (Paragraphs, headings and lists use the
 * shared rich editor, `rich-editable.tsx`, where Enter starts a new
 * paragraph instead.)
 */
function useEditSession(onChanged: (el: HTMLElement) => void) {
  const session = React.useRef<EditSession | null>(null);
  if (session.current === null) session.current = editSession();
  const [key, setKey] = React.useState(0);
  return {
    key,
    onFocus: (e: React.FocusEvent<HTMLElement>) => session.current?.begin(e.currentTarget.innerHTML),
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      if (session.current?.end(e.currentTarget.innerHTML, "blur").save) onChanged(e.currentTarget);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === "Escape") {
        e.preventDefault();
        const { revert } = session.current!.end(e.currentTarget.innerHTML, "Escape");
        e.currentTarget.blur();
        if (revert) setKey((k) => k + 1);
      } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        // Blur ends the session and saves.
        e.currentTarget.blur();
      }
    },
  };
}

/** What became of a chunk the reader rewrote: the hidden mark follows it. */
export interface ChunkRemap {
  from: string;
  to: string[];
}

export function EditableAnswer({
  text,
  original,
  onChange,
  onChartTable,
  hidden = NONE,
  onToggleHidden,
  onRemoveChunk,
  onSource,
}: {
  /** The answer as shown (edited or not). */
  text: string;
  /** The answer as returned: which tables can be charted is read from it,
   * so a chart is always of the figures as returned. */
  original: string;
  onChange: (next: string, remap?: ChunkRemap) => void;
  onChartTable?: (datasetId: string) => void;
  /** Chunks kept out of the export, by Markdown (`hiddenChunks`). */
  hidden?: string[];
  onToggleHidden?: (index: number, source: string) => void;
  onRemoveChunk?: (index: number, source: string, kind: AnswerChunk["kind"]) => void;
  /** "Edit source": the whole answer as Markdown. */
  onSource?: () => void;
}) {
  // Commits read the latest text, not the text of the render that made
  // the editable: Tab from one cell to the next commits the first while
  // the second is already focused.
  const latest = React.useRef({ text, onChange });
  React.useEffect(() => {
    latest.current = { text, onChange };
  });
  const root = React.useRef<HTMLDivElement>(null);
  /** Where the caret goes once a merge has rendered. */
  const pendingCaret = React.useRef<{ index: number; offset: number } | null>(null);

  const commitChunk = React.useCallback((index: number, md: string) => {
    const { text: cur, onChange: change } = latest.current;
    const chunk = answerChunks(cur)[index];
    if (!chunk || chunk.source === md) return;
    change(replaceChunk(cur, chunk, md), { from: chunk.source, to: answerChunks(md).map((c) => c.source) });
  }, []);

  const commitCell = React.useCallback((index: number, row: number, col: number, md: string) => {
    const { text: cur, onChange: change } = latest.current;
    const chunk = answerChunks(cur)[index];
    if (!chunk || chunk.kind !== "table") return;
    const next = replaceTableCell(chunk.source, row, col, md);
    if (next !== chunk.source) change(replaceChunk(cur, chunk, next), { from: chunk.source, to: [next] });
  }, []);

  /** Backspace at the start of chunk `index`: join it to the one before. */
  const mergeBack = React.useCallback((index: number, md: string): boolean => {
    const { text: cur, onChange: change } = latest.current;
    const r = mergeChunkBackward(cur, index, md);
    if (!r) return false;
    const prev = root.current?.querySelector(`[data-chunk="${index - 1}"] [data-rich-edit]`) ?? null;
    // The caret lands at the join: after the space that was added.
    pendingCaret.current = { index: index - 1, offset: visibleLength(prev) + (r.space ? 1 : 0) };
    change(r.text, { from: r.previous.source, to: [r.merged] });
    return true;
  }, []);

  React.useLayoutEffect(() => {
    const p = pendingCaret.current;
    if (!p) return;
    pendingCaret.current = null;
    const el = root.current?.querySelector(`[data-chunk="${p.index}"] [data-rich-edit]`) as HTMLElement | null;
    if (!el) return;
    el.focus();
    placeCaret(el, p.offset);
  }, [text]);

  const chunks = React.useMemo(() => answerChunks(text), [text]);
  const hiddenSet = React.useMemo(() => new Set(hidden), [hidden]);
  const tableOrigin = React.useMemo(() => originalTableIndexes(text, original), [text, original]);
  const chartable = React.useMemo(() => {
    const out = new Set<number>();
    parseMarkdownTables(original).forEach((t, i) => {
      if (answerTableDataset(t, i, undefined)) out.add(i);
    });
    return out;
  }, [original]);

  let tableNo = 0;
  const seen = new Map<string, number>();
  return (
    <div ref={root} className="prose-body text-[15px] leading-relaxed text-body">
      {chunks.map((c, i) => {
        // Keyed by content, not position: a paragraph split above this
        // one must not remount (and drop the caret from) this one.
        const occurrence = seen.get(c.source) ?? 0;
        seen.set(c.source, occurrence + 1);
        const key = `${c.kind}:${occurrence}:${c.source}`;
        const isHidden = hiddenSet.has(c.source.trim());
        let content: React.ReactNode;
        if (c.kind === "table") {
          // Numbered as `parseMarkdownTables` numbers them, which is how
          // answer datasets are named (`answer:<n>`).
          const shown = parseMarkdownTables(c.source).length > 0 ? tableNo++ : -1;
          const n = shown >= 0 ? tableOrigin[shown] : -1;
          content = (
            <div className="my-3">
              <EditableTable index={i} source={c.source} onCommitCell={commitCell} />
              {onChartTable && n >= 0 && chartable.has(n) && (
                <div className="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    onClick={() => onChartTable(`answer:${n}`)}
                    className="inline-flex shrink-0 items-center gap-1 border border-hairline bg-white px-2 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-ink hover:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
                  >
                    Chart this table
                  </button>
                </div>
              )}
            </div>
          );
        } else {
          content = <EditableText index={i} source={c.source} onCommit={commitChunk} onMergeBack={mergeBack} onSource={onSource} />;
        }
        return (
          <div
            key={key}
            data-chunk={i}
            data-chunk-hidden={isHidden ? "" : undefined}
            className={cn("group/chunk relative", isHidden && "-ml-2.5 border-l-2 border-dashed border-hairline pl-2")}
          >
            <div className={isHidden ? "opacity-50" : undefined}>{content}</div>
            {(onToggleHidden || onRemoveChunk) && (
              <ChunkControls
                kind={c.kind}
                hidden={isHidden}
                onToggleHidden={onToggleHidden ? () => onToggleHidden(i, c.source) : undefined}
                onRemove={onRemoveChunk ? () => onRemoveChunk(i, c.source, c.kind) : undefined}
              />
            )}
            {isHidden && onToggleHidden && (
              <button
                type="button"
                onClick={() => onToggleHidden(i, c.source)}
                className="mb-2 inline-flex min-h-7 items-center gap-1.5 bg-surface-soft px-2 text-[11px] text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11"
              >
                <EyeOff className="h-3 w-3" aria-hidden /> Not exported · <span className="underline underline-offset-2">Include</span>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

const NONE: string[] = [];

/**
 * "Keep out of the export" and "Delete" for one paragraph, list or
 * table. With a pointer they sit in the margin beside the piece under
 * it; on touch, under the piece being edited.
 */
function ChunkControls({
  kind,
  hidden,
  onToggleHidden,
  onRemove,
}: {
  kind: AnswerChunk["kind"];
  hidden: boolean;
  onToggleHidden?: () => void;
  onRemove?: () => void;
}) {
  const what = kind === "table" ? "table" : "paragraph";
  const btn =
    "inline-flex h-7 w-7 items-center justify-center border border-hairline bg-white text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11";
  return (
    <div
      // Keep the caret where it is: the buttons act on stored text.
      onMouseDown={(e) => e.preventDefault()}
      data-chunk-controls=""
      className={cn(
        "z-10 gap-1",
        "[@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:absolute [@media(hover:hover)]:-right-9 [@media(hover:hover)]:top-0 [@media(hover:hover)]:flex [@media(hover:hover)]:flex-col [@media(hover:hover)]:opacity-0",
        "[@media(hover:hover)]:group-hover/chunk:pointer-events-auto [@media(hover:hover)]:group-hover/chunk:opacity-100 [@media(hover:hover)]:group-focus-within/chunk:pointer-events-auto [@media(hover:hover)]:group-focus-within/chunk:opacity-100",
        "[@media(hover:none)]:mb-2 [@media(hover:none)]:hidden [@media(hover:none)]:group-focus-within/chunk:flex",
      )}
    >
      {onToggleHidden && !hidden && (
        <button type="button" onClick={onToggleHidden} title={`Keep this ${what} out of the export`} aria-label={`Keep this ${what} out of the export`} className={cn(btn, "hover:text-ink")}>
          <EyeOff className="h-3.5 w-3.5" />
        </button>
      )}
      {onRemove && (
        <button type="button" onClick={onRemove} title={`Delete this ${what}`} aria-label={`Delete this ${what}`} className={cn(btn, "hover:border-error/40 hover:text-error")}>
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/** A paragraph, heading, list or code block of the answer. */
const EditableText = React.memo(function EditableText({
  index,
  source,
  onCommit,
  onMergeBack,
  onSource,
}: {
  index: number;
  source: string;
  onCommit: (index: number, md: string) => void;
  onMergeBack: (index: number, md: string) => boolean;
  onSource?: () => void;
}) {
  return (
    <RichEditable
      label="Answer text"
      headingLevel={3}
      data-answer-edit="text"
      onCommit={(md) => onCommit(index, md)}
      onMergeBack={(md) => onMergeBack(index, md)}
      onSource={onSource}
      onClick={openLinkOnModifiedClick}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkReadableMoney]} components={MD_COMPONENTS}>
        {source}
      </ReactMarkdown>
    </RichEditable>
  );
});

function EditableTable({
  index,
  source,
  onCommitCell,
}: {
  index: number;
  source: string;
  onCommitCell: (index: number, row: number, col: number, md: string) => void;
}) {
  const t = parseTableChunk(source);
  const width = t.header.length;
  const cells = (row: string[]) => Array.from({ length: width }, (_, c) => row[c] ?? "");
  return (
    <div className="-mx-1 overflow-x-auto px-1">
      <table className="!my-0 w-full text-sm">
        <thead>
          <tr>
            {cells(t.header).map((cell, c) => (
              <EditableCell key={`0:${c}:${cell}`} header index={index} row={0} col={c} source={cell} align={t.align[c]} onCommit={onCommitCell} />
            ))}
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row, r) => (
            <tr key={r}>
              {cells(row).map((cell, c) => (
                <EditableCell key={`${r + 1}:${c}:${cell}`} index={index} row={r + 1} col={c} source={cell} align={t.align[c]} onCommit={onCommitCell} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const EditableCell = React.memo(function EditableCell({
  header,
  index,
  row,
  col,
  source,
  align,
  onCommit,
}: {
  header?: boolean;
  index: number;
  row: number;
  col: number;
  source: string;
  align: CellAlign;
  onCommit: (index: number, row: number, col: number, md: string) => void;
}) {
  const { key, ...session } = useEditSession((el) => onCommit(index, row, col, inlineMarkdown(el)));
  const Tag = header ? "th" : "td";
  return (
    <Tag
      key={key}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      aria-label={header ? `Column heading ${col + 1}` : `Row ${row}, column ${col + 1}`}
      data-answer-edit="cell"
      {...session}
      onClick={openLinkOnModifiedClick}
      style={align ? { textAlign: align } : undefined}
      className={cn(
        "py-1 pr-3 align-top",
        header ? "border-b border-ink/60 text-left font-medium text-ink" : "border-b border-hairline",
        EDITABLE,
      )}
    >
      {/* A cell is inline Markdown: "1. Finance" in a table is not a list. */}
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={INLINE_COMPONENTS}>
        {source.replace(/^(\d+)([.)]\s)/, "$1\\$2").replace(/^([-*+>#])(?=\s|#)/, "\\$1")}
      </ReactMarkdown>
    </Tag>
  );
});
