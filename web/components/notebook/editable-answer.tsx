"use client";

/**
 * An answer in a notebook, editable where it stands: click into a
 * sentence or a table cell and type. There is no edit mode — each
 * paragraph, heading, list and cell is its own plain-text editable, and
 * leaving it (click away, Enter, Tab to the next cell) writes the change
 * back into the answer's Markdown as one undo step. Esc cancels: the
 * piece goes back to what it said when editing began.
 *
 * Only the piece that changed is rewritten (`lib/answer-edit.ts` splices
 * by source range), so an answer nobody touched is never marked as
 * edited, and a touched one changes nowhere but where it was touched.
 */

import * as React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  answerChunks,
  blockMarkdown,
  inlineMarkdown,
  parseTableChunk,
  replaceChunk,
  replaceTableCell,
  type CellAlign,
} from "@/lib/answer-edit";
import { answerTableDataset, parseMarkdownTables } from "@/lib/answer-tables";
import { editSession, type EditSession } from "@/lib/edit-session";
import { remarkReadableMoney } from "@/lib/readable-money";
import { cn } from "@/lib/utils";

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
 * One editing session of a piece of the answer. The innerHTML when
 * editing began tells "visited" from "changed". Enter or leaving saves;
 * Esc cancels, by remounting the piece from its source (`key`), so the
 * DOM React drew is never patched by hand.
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

// Pointer: a light frame on hover says "this can be typed in"; a firm
// one while typing says "you are editing this".
const EDITABLE =
  "cursor-text outline-none transition-[background-color,box-shadow] [@media(hover:hover)]:hover:bg-surface-soft/70 [@media(hover:hover)]:hover:shadow-[inset_0_0_0_1px_rgba(31,68,112,0.25)] focus:!bg-white focus:!shadow-[inset_0_0_0_2px_rgba(31,68,112,0.8)]";

export function EditableAnswer({
  text,
  original,
  onChange,
  onChartTable,
}: {
  /** The answer as shown (edited or not). */
  text: string;
  /** The answer as returned: which tables can be charted is read from it,
   * so a chart is always of the figures as returned. */
  original: string;
  onChange: (next: string) => void;
  onChartTable?: (datasetId: string) => void;
}) {
  // Commits read the latest text, not the text of the render that made
  // the editable: Tab from one cell to the next commits the first while
  // the second is already focused.
  const latest = React.useRef({ text, onChange });
  React.useEffect(() => {
    latest.current = { text, onChange };
  });

  const commitChunk = React.useCallback((index: number, md: string) => {
    const { text: cur, onChange: change } = latest.current;
    const chunk = answerChunks(cur)[index];
    if (!chunk || chunk.source === md) return;
    change(replaceChunk(cur, chunk, md));
  }, []);

  const commitCell = React.useCallback((index: number, row: number, col: number, md: string) => {
    const { text: cur, onChange: change } = latest.current;
    const chunk = answerChunks(cur)[index];
    if (!chunk || chunk.kind !== "table") return;
    const next = replaceTableCell(chunk.source, row, col, md);
    if (next !== chunk.source) change(replaceChunk(cur, chunk, next));
  }, []);

  const chunks = React.useMemo(() => answerChunks(text), [text]);
  const chartable = React.useMemo(() => {
    const out = new Set<number>();
    parseMarkdownTables(original).forEach((t, i) => {
      if (answerTableDataset(t, i, undefined)) out.add(i);
    });
    return out;
  }, [original]);

  let tableNo = 0;
  return (
    <div className="prose-body text-[15px] leading-relaxed text-body">
      {chunks.map((c, i) => {
        if (c.kind === "table") {
          // Numbered as `parseMarkdownTables` numbers them, which is how
          // answer datasets are named (`answer:<n>`).
          const n = parseMarkdownTables(c.source).length > 0 ? tableNo++ : -1;
          return (
            <div key={`t${i}`} className="my-3">
              <EditableTable index={i} source={c.source} onCommitCell={commitCell} />
              {onChartTable && n >= 0 && chartable.has(n) && (
                <div className="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    onClick={() => onChartTable(`answer:${n}`)}
                    className="inline-flex shrink-0 items-center gap-1 border border-hairline bg-white px-2 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-ink hover:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                  >
                    Chart this table
                  </button>
                </div>
              )}
            </div>
          );
        }
        return <EditableText key={`p${i}:${c.source}`} index={i} source={c.source} onCommit={commitChunk} />;
      })}
    </div>
  );
}

/** A paragraph, heading, list or code block of the answer. */
const EditableText = React.memo(function EditableText({
  index,
  source,
  onCommit,
}: {
  index: number;
  source: string;
  onCommit: (index: number, md: string) => void;
}) {
  const { key, ...session } = useEditSession((el) => onCommit(index, blockMarkdown(el)));
  return (
    <div
      key={key}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="Answer text"
      data-answer-edit="text"
      {...session}
      onClick={openLinkOnModifiedClick}
      className={cn("prose-body -mx-1.5 px-1.5", EDITABLE)}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkReadableMoney]} components={MD_COMPONENTS}>
        {source}
      </ReactMarkdown>
    </div>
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
