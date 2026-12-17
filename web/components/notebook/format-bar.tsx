"use client";

/**
 * One floating format bar for everything typed in a notebook: answer
 * text and text blocks alike. It appears over whatever editor has focus
 * (`[data-rich-edit]`, see `rich-editable.tsx`) and drives it with the
 * commands `lib/rich-text.ts` decides on. On a touch screen it docks at
 * the bottom of the visible screen, above the keyboard, with 44px
 * buttons.
 *
 * Buttons never take focus (mousedown is cancelled), so the selection
 * they act on is still there when they run. The link box does take
 * focus; the editor stays in its edit until the box is done with.
 */

import * as React from "react";
import { Bold, Code2, Heading, Italic, Link2, List, ListOrdered } from "lucide-react";
import { commandFor, EMPTY_FORMAT, FORMAT_COMMANDS, isActive, normalizeLinkUrl, type FormatCommand, type FormatState } from "@/lib/rich-text";
import { cn } from "@/lib/utils";
import { useCoarsePointer } from "./editable-answer";

const ICONS: Record<FormatCommand, React.ComponentType<{ className?: string }>> = {
  bold: Bold,
  italic: Italic,
  link: Link2,
  bulleted: List,
  numbered: ListOrdered,
  heading: Heading,
};

function editorOf(node: Node | null): HTMLElement | null {
  const el = node && (node.nodeType === 1 ? (node as HTMLElement) : node.parentElement);
  return (el?.closest?.("[data-rich-edit]") as HTMLElement | null) ?? null;
}

function readState(editor: HTMLElement): FormatState {
  const sel = window.getSelection();
  const anchor = sel?.anchorNode;
  const el = anchor ? (anchor.nodeType === 1 ? (anchor as HTMLElement) : anchor.parentElement) : null;
  if (!el || !editor.contains(el)) return EMPTY_FORMAT;
  const a = el.closest("a");
  const list = el.closest("ul,ol");
  const h = el.closest("h1,h2,h3,h4,h5,h6");
  return {
    bold: document.queryCommandState("bold"),
    italic: document.queryCommandState("italic"),
    link: a && editor.contains(a) ? (a.getAttribute("href") ?? "") : null,
    list: list && editor.contains(list) ? (list.tagName === "OL" ? "ol" : "ul") : null,
    heading: h && editor.contains(h) ? Number(h.tagName.slice(1)) : 0,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export function FormatBar() {
  const coarse = useCoarsePointer();
  const bar = React.useRef<HTMLDivElement>(null);
  const [editor, setEditor] = React.useState<HTMLElement | null>(null);
  const editorRef = React.useRef<HTMLElement | null>(null);
  const [state, setState] = React.useState<FormatState>(EMPTY_FORMAT);
  const [pos, setPos] = React.useState<{ top: number; left: number } | null>(null);
  const [linking, setLinking] = React.useState(false);
  const [url, setUrl] = React.useState("");
  const [badUrl, setBadUrl] = React.useState(false);
  const saved = React.useRef<Range | null>(null);

  const place = React.useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const vv = window.visualViewport;
    const h = bar.current?.offsetHeight || 40;
    const w = bar.current?.offsetWidth || 320;
    if (window.matchMedia("(pointer: coarse)").matches) {
      // Above the on-screen keyboard: the visual viewport ends where it starts.
      const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      setPos({ top: bottom - h - 8, left: 8 });
      return;
    }
    const rect = ed.getBoundingClientRect();
    const docBar = document.querySelector("[data-doc-bar]")?.getBoundingClientRect().bottom ?? 0;
    let top = rect.top - h - 6;
    if (top < docBar + 4) top = Math.min(rect.bottom + 6, Math.max(docBar + 4, top));
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - w - 8);
    setPos({ top, left });
  }, []);

  const refresh = React.useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (bar.current?.contains(active)) return;
    const ed = editorOf(active);
    editorRef.current = ed;
    setEditor(ed);
    if (!ed) {
      setLinking(false);
      return;
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && ed.contains(sel.anchorNode)) saved.current = sel.getRangeAt(0).cloneRange();
    setState(readState(ed));
    place();
  }, [place]);

  React.useEffect(() => {
    const later = () => setTimeout(refresh, 0);
    document.addEventListener("selectionchange", refresh);
    document.addEventListener("focusin", refresh);
    document.addEventListener("focusout", later);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      document.removeEventListener("selectionchange", refresh);
      document.removeEventListener("focusin", refresh);
      document.removeEventListener("focusout", later);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [refresh, place]);

  /** Focus back in the editor, with the selection the bar acts on. */
  const restore = () => {
    const ed = editorRef.current;
    if (!ed) return false;
    ed.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (sel && saved.current && ed.contains(saved.current.startContainer)) {
      sel.removeAllRanges();
      sel.addRange(saved.current);
    }
    return true;
  };

  const startLink = React.useCallback(() => {
    if (!editorRef.current) return;
    setUrl(readState(editorRef.current).link ?? "");
    setBadUrl(false);
    setLinking(true);
  }, []);

  // Placed once it has a size, and again when the link box changes it.
  React.useLayoutEffect(() => {
    if (editor) place();
  }, [editor, linking, place]);

  React.useEffect(() => {
    document.addEventListener("mq:format-link", startLink);
    return () => document.removeEventListener("mq:format-link", startLink);
  }, [startLink]);

  const run = (cmd: FormatCommand) => {
    const ed = editorRef.current;
    if (!ed) return;
    if (cmd === "link" && state.link === null) {
      startLink();
      return;
    }
    const c = commandFor(cmd, state, { headingLevel: Number(ed.dataset.headingLevel ?? 3) });
    if (!c || !restore()) return;
    document.execCommand(c.command, false, c.value);
    refresh();
  };

  const applyLink = () => {
    const href = normalizeLinkUrl(url);
    if (!href) {
      setBadUrl(true);
      return;
    }
    setLinking(false);
    if (!restore()) return;
    const sel = window.getSelection();
    if (sel?.isCollapsed) document.execCommand("insertHTML", false, `<a href="${escapeHtml(href)}">${escapeHtml(url.trim())}</a>`);
    else document.execCommand("createLink", false, href);
    refresh();
  };

  const closeLink = (refocus: boolean) => {
    setLinking(false);
    if (refocus) restore();
    else editorRef.current?.dispatchEvent(new Event("mq:commit"));
  };

  if (!editor) return null;

  const btn = cn(
    "inline-flex h-8 min-w-8 items-center justify-center px-1.5 text-ink hover:bg-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy",
    coarse && "h-11 min-w-11",
  );

  return (
    <div
      ref={bar}
      data-format-bar
      role="toolbar"
      aria-label="Format text"
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("input")) e.preventDefault();
      }}
      style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
      className={cn(
        "fixed z-50 flex items-center gap-0.5 border border-ink bg-white p-0.5 shadow-md",
        coarse && "right-2 overflow-x-auto",
      )}
    >
      {linking ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            applyLink();
          }}
        >
          <label className="label-caps px-1.5 text-[10px] text-muted" htmlFor="mq-link-url">
            Link
          </label>
          <input
            id="mq-link-url"
            autoFocus
            value={url}
            aria-invalid={badUrl || undefined}
            onChange={(e) => {
              setUrl(e.target.value);
              setBadUrl(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeLink(true);
              }
            }}
            onBlur={(e) => {
              const next = e.relatedTarget as HTMLElement | null;
              if (next && (bar.current?.contains(next) || next === editorRef.current)) return;
              closeLink(false);
            }}
            placeholder="statcan.gc.ca/…"
            className={cn("h-8 w-56 border border-hairline px-2 text-sm text-ink focus:border-navy focus:outline-none", coarse && "h-11", badUrl && "border-error")}
          />
          <button type="submit" className={cn(btn, "font-mono text-[11px] uppercase tracking-[0.1em]")}>
            Add
          </button>
          {badUrl && <span className="px-1 text-xs text-error">Not a web address</span>}
        </form>
      ) : (
        <>
          {FORMAT_COMMANDS.map((c) => {
            const Icon = ICONS[c.id];
            const on = isActive(c.id, state);
            const label = c.id === "link" && on ? "Remove link" : c.label;
            return (
              <button
                key={c.id}
                type="button"
                tabIndex={-1}
                title={coarse || !c.keys ? label : `${label} (${c.keys.replace("Meta+", "⌘")})`}
                aria-label={label}
                aria-pressed={c.id === "link" ? undefined : on}
                onClick={() => run(c.id)}
                className={cn(btn, on && "bg-surface-card")}
              >
                <Icon className="h-4 w-4" />
              </button>
            );
          })}
          <span className="mx-0.5 h-5 w-px bg-hairline" aria-hidden />
          <button
            type="button"
            tabIndex={-1}
            title="Edit the Markdown source"
            onClick={() => editorRef.current?.dispatchEvent(new Event("mq:source"))}
            className={cn(btn, "gap-1 font-mono text-[10px] uppercase tracking-[0.1em] text-muted hover:text-ink")}
          >
            <Code2 className="h-3.5 w-3.5" /> Source
          </button>
        </>
      )}
    </div>
  );
}
