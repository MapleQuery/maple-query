"use client";

/**
 * An answer in a notebook, editable where it stands: click into a
 * sentence or a table cell and type. There is no edit mode — each
 * paragraph, heading, list and cell is its own plain-text editable, and
 * leaving it (click away, Enter, Esc, Tab to the next cell) writes the
 * change back into the answer's Markdown as one undo step.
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
import { cn } from "@/lib/utils";

const LINK_CLASS = "text-navy underline decoration-coral/45 decoration-1 underline-offset-[3px]";

/** Links inside an editable: a plain anchor (no client-side routing on a
 * click meant to place the caret); ⌘/Ctrl-click opens it. */
function EditableLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  return (
    <a href={href} className={LINK_CLASS} title={`${href ?? ""} (⌘/Ctrl-click to open)`}>
      {children}
    </a>
  );
}

const MD_COMPONENTS = { a: EditableLink };
const INLINE_COMPONENTS = { a: EditableLink, p: ({ children }: { children?: React.ReactNode }) => <>{children}</> };

function openLinkOnModifiedClick(e: React.MouseEvent) {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  if (e.metaKey || e.ctrlKey) window.open(a.href, "_blank", "noopener,noreferrer");
}

/** Enter and Esc both mean "done with this piece". */
function leaveOnEnterOrEscape(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key === "Escape" || (e.key === "Enter" && !e.nativeEvent.isComposing)) {
    e.preventDefault();
    e.currentTarget.blur();
  }
}

/** The innerHTML when editing began, to tell "visited" from "changed". */
function useEditSession(onChanged: (el: HTMLElement) => void) {
  const before = React.useRef<string | null>(null);
  return {
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      before.current = e.currentTarget.innerHTML;
    },
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      const was = before.current;
      before.current = null;
      if (was !== null && e.currentTarget.innerHTML !== was) onChanged(e.currentTarget);
    },
  };
}

const EDITABLE =
  "cursor-text outline-none transition-colors hover:bg-surface-soft/70 focus:bg-surface-soft/50 focus:shadow-[inset_0_0_0_1px_rgba(31,68,112,0.45)]";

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
  const session = useEditSession((el) => onCommit(index, blockMarkdown(el)));
  return (
    <div
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="Answer text"
      data-answer-edit="text"
      {...session}
      onKeyDown={leaveOnEnterOrEscape}
      onClick={openLinkOnModifiedClick}
      className={cn("prose-body -mx-1.5 px-1.5", EDITABLE)}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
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
  const session = useEditSession((el) => onCommit(index, row, col, inlineMarkdown(el)));
  const Tag = header ? "th" : "td";
  return (
    <Tag
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      aria-label={header ? `Column heading ${col + 1}` : `Row ${row}, column ${col + 1}`}
      data-answer-edit="cell"
      {...session}
      onKeyDown={leaveOnEnterOrEscape}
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
