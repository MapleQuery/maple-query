"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, BookOpen, BookPlus, Check, ChevronDown, Copy, FilePlus2 } from "lucide-react";
import { notebooks } from "@/lib/storage";
import { addTurnsToNotebook, notebookHasTurn, type TurnSnapshot } from "@/lib/turn-to-block";
import { NOTEBOOK_FIRST } from "@/lib/workspace";
import { useToast } from "@/components/ui/toast";
import { track } from "@/lib/analytics";

/**
 * Under every finished answer: take it to a notebook, or copy it.
 *
 * The answer moves as finished blocks — the question, the cited answer,
 * its data, and a chart for each dataset worth one — so nothing re-runs
 * and the notebook shows the numbers just read. With `NOTEBOOK_FIRST`
 * the main button also goes there ("Open in notebook"); the menu keeps
 * "add without leaving", a new notebook, and recent ones.
 */
export function TurnActions({
  turn,
  linked,
  conversationId,
  conversationTitle,
  onAdded,
}: {
  turn: TurnSnapshot;
  /** The notebook this conversation feeds, once it feeds one. Answers
   * collect there instead of each click minting a new notebook. */
  linked: { id: string; title: string } | null;
  conversationId: string;
  conversationTitle: string;
  onAdded: (nb: { id: string; title: string }) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [added, setAdded] = React.useState<{ id: string; title: string } | null>(null);
  const [recent, setRecent] = React.useState<{ id: string; title: string }[]>([]);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const add = (target: { notebookId: string } | { newTitle?: string }, go: boolean) => {
    const existing = "notebookId" in target ? notebooks.load(target.notebookId) : null;
    const already = existing && notebookHasTurn(existing, turn);
    const nb = already ? existing : addTurnsToNotebook([turn], target, { conversationId, title: conversationTitle });
    // The block this answer is in: an existing notebook opens scrolled
    // to it, flashing once, instead of at the top with no sign of where
    // it went.
    const landed = already
      ? existing.blocks.find(
          (b) => b.type === "query" && b.question === turn.question && b.result?.assistantText === turn.assistantText,
        )
      : nb.blocks[existing?.blocks.length ?? 0];
    setAdded({ id: nb.id, title: nb.title });
    onAdded({ id: nb.id, title: nb.title });
    setOpen(false);
    track("chat_turn_added_to_notebook", { new_notebook: !("notebookId" in target), opened: go });
    if (go) router.push(existing && landed ? `/notebook/${nb.id}?focus=${landed.id}` : `/notebook/${nb.id}`);
  };

  const primaryTarget = linked ? { notebookId: linked.id } : { newTitle: conversationTitle };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(turn.assistantText);
      toast.show("Answer copied", "success");
    } catch {
      toast.show("Could not copy to the clipboard", "error");
    }
  };

  const BTN =
    "inline-flex items-center gap-1.5 px-2.5 py-1 hover:bg-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div ref={ref} className="relative">
        <div className="inline-flex overflow-hidden rounded-md border border-hairline bg-white text-xs shadow-sm">
          <button
            type="button"
            onClick={() => add(primaryTarget, NOTEBOOK_FIRST)}
            title={
              NOTEBOOK_FIRST
                ? linked
                  ? `Open this answer and its charts in “${linked.title}”`
                  : "Open this answer and its charts in a new notebook"
                : linked
                  ? `Append to “${linked.title}”`
                  : "Start a notebook from this answer"
            }
            className={`${BTN} max-w-[18rem] text-ink`}
          >
            {NOTEBOOK_FIRST ? (
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-navy" />
            ) : (
              <BookPlus className="h-3.5 w-3.5 shrink-0 text-navy" />
            )}
            <span className="truncate">
              {NOTEBOOK_FIRST ? "Open in notebook" : linked ? `Add to ${linked.title}` : "Add to notebook"}
            </span>
          </button>
          <button
            type="button"
            aria-label="More notebook options"
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              if (!open) setRecent(notebooks.list().slice(0, 6));
              setOpen(!open);
            }}
            className="border-l border-hairline px-1.5 text-muted hover:bg-surface-soft hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>
        {open && (
          <div role="menu" className="absolute left-0 z-20 mt-1 w-72 rounded-lg border border-hairline bg-white p-1 shadow-lg">
            {NOTEBOOK_FIRST && (
              <MenuItem onClick={() => add(primaryTarget, false)} icon={<BookPlus className="h-4 w-4 text-navy" />}>
                {linked ? `Add to “${linked.title}” and stay here` : "Add to a new notebook and stay here"}
              </MenuItem>
            )}
            <MenuItem onClick={() => add({ newTitle: conversationTitle }, NOTEBOOK_FIRST)} icon={<FilePlus2 className="h-4 w-4 text-navy" />}>
              New notebook
            </MenuItem>
            {recent.length > 0 && (
              <>
                <p className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-muted">Add to an existing notebook</p>
                {recent.map((n) => (
                  <MenuItem key={n.id} onClick={() => add({ notebookId: n.id }, NOTEBOOK_FIRST)}>
                    <span className="truncate">{n.title || "Untitled notebook"}</span>
                  </MenuItem>
                ))}
              </>
            )}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-white px-2.5 py-1 text-xs text-muted shadow-sm hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
      >
        <Copy className="h-3.5 w-3.5" />
        Copy
      </button>
      {added && (
        <span className="inline-flex animate-rise items-center gap-1.5 text-xs text-muted" role="status">
          <Check className="h-3.5 w-3.5 text-success" />
          In{" "}
          <Link href={`/notebook/${added.id}`} className="inline-flex items-center gap-0.5 font-medium text-navy underline decoration-coral/40 underline-offset-2 hover:decoration-coral">
            {added.title}
            <ArrowUpRight className="h-3 w-3" />
          </Link>
        </span>
      )}
    </div>
  );
}

function MenuItem({
  onClick,
  icon,
  children,
}: {
  onClick: () => void;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-body hover:bg-surface-soft hover:text-ink focus-visible:bg-surface-soft focus-visible:outline-none"
    >
      {icon}
      {children}
    </button>
  );
}
