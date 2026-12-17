"use client";

/**
 * The one editor for text in a notebook: a paragraph-and-lists piece of
 * an answer, or a whole text block. What you see is what is stored:
 * the Markdown is rendered, typed into in place, and written back to
 * Markdown when you leave (`blockMarkdown`), as one undo step.
 *
 * Writing is the browser's own: Enter starts a new paragraph (or the
 * next list item; Enter on an empty item ends the list), Shift+Enter a
 * line break, Backspace at the start of a heading makes it a paragraph,
 * and — when the owner allows it — Backspace at the start joins this
 * piece to the one before (`onMergeBack`). Esc cancels everything since
 * focus came in; leaving saves. `#`, `-`, `1.` and a space at the start
 * of a line, and `**bold**` / `*italic*`, format as you type. Pasting
 * pastes text, never another page's styling.
 *
 * The floating format bar (`format-bar.tsx`) drives the same editor:
 * focus moving into the bar does not end the edit, and the bar can ask
 * the editor to save (`mq:commit`) or to open its Markdown source
 * (`mq:source`).
 */

import * as React from "react";
import { blockMarkdown } from "@/lib/answer-edit";
import { editSession, type EditSession } from "@/lib/edit-session";
import { inlineShortcut, markdownShortcut } from "@/lib/rich-text";
import { cn } from "@/lib/utils";

/** Pointer: a light frame on hover says "this can be typed in"; a firm
 * one while typing says "you are editing this". */
export const EDITABLE =
  "cursor-text outline-none transition-[background-color,box-shadow] [@media(hover:hover)]:hover:bg-surface-soft/70 [@media(hover:hover)]:hover:shadow-[inset_0_0_0_1px_rgba(31,68,112,0.25)] focus:!bg-white focus:!shadow-[inset_0_0_0_2px_rgba(31,68,112,0.8)]";

const BLOCK_SELECTOR = "p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,div";

/** Text a reader sees in `el`, without controls drawn inside it (a
 * link's ↗). */
function visibleText(el: Node): Text[] {
  const out: Text[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) out.push(n as Text);
    else if (n.nodeType === 1 && !(n as HTMLElement).hasAttribute("data-md-skip")) n.childNodes.forEach(walk);
  };
  walk(el);
  return out;
}

export function visibleLength(el: Element | null): number {
  return el ? visibleText(el).reduce((n, t) => n + (t.textContent ?? "").length, 0) : 0;
}

/** Put the caret `offset` characters into `el`'s visible text. */
export function placeCaret(el: HTMLElement, offset: number) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let left = offset;
  const texts = visibleText(el);
  const hit = texts.find((t) => {
    const len = (t.textContent ?? "").length;
    if (left <= len) return true;
    left -= len;
    return false;
  });
  if (hit) range.setStart(hit, left);
  else {
    range.selectNodeContents(el);
    range.collapse(false);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** True when the caret sits before every character of `el`. */
function caretAtStart(el: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !el.contains(sel.anchorNode)) return false;
  const r = document.createRange();
  r.selectNodeContents(el);
  r.setEnd(sel.anchorNode!, sel.anchorOffset);
  return r.toString().replace(/[\u200b\s]/g, "") === "";
}

/** The paragraph, item or heading the caret is in, inside `root`. */
function caretBlock(root: HTMLElement): HTMLElement | null {
  const sel = window.getSelection();
  const n = sel?.anchorNode;
  if (!n) return null;
  const el = (n.nodeType === 1 ? (n as HTMLElement) : n.parentElement)?.closest(BLOCK_SELECTOR) as HTMLElement | null;
  return el && root.contains(el) && el !== root ? el : root;
}

function exec(command: string, value?: string) {
  // The browser's editing commands are the only way to edit a
  // contentEditable that keeps its own undo stack. Deprecated in name,
  // supported everywhere this app runs.
  document.execCommand(command, false, value);
}

/** One edit session per mounted editor: from focus to leaving. */
function useRichSession(): EditSession {
  const [session] = React.useState(editSession);
  return session;
}

export interface RichEditableProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onChange" | "children"> {
  /** The rendered Markdown. */
  children: React.ReactNode;
  /** Leaving with a change: the piece as Markdown. */
  onCommit: (markdown: string) => void;
  /** The heading the format bar's Heading button makes (2 in a text
   * block, 3 in an answer). */
  headingLevel: 2 | 3;
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Backspace at the very start: join this piece (as Markdown) to the
   * one before. Returns false when there is nothing to join to. */
  onMergeBack?: (markdown: string) => boolean;
  /** "Edit source" from the format bar. */
  onSource?: () => void;
}

export function RichEditable({
  children,
  onCommit,
  headingLevel,
  label,
  placeholder,
  autoFocus,
  onMergeBack,
  onSource,
  className,
  ...rest
}: RichEditableProps) {
  const session = useRichSession();
  const ref = React.useRef<HTMLDivElement>(null);
  const [key, setKey] = React.useState(0);
  const live = React.useRef({ onCommit, onSource });
  React.useEffect(() => {
    live.current = { onCommit, onSource };
  });

  const save = React.useCallback(
    (el: HTMLElement) => {
      if (session.end(el.innerHTML, "blur").save) live.current.onCommit(blockMarkdown(el));
    },
    [session],
  );

  // The format bar asks to save (focus left it for good) or to show the
  // Markdown source.
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onSaveEvent = () => save(el);
    const onSourceEvent = () => {
      save(el);
      live.current.onSource?.();
    };
    el.addEventListener("mq:commit", onSaveEvent);
    el.addEventListener("mq:source", onSourceEvent);
    return () => {
      el.removeEventListener("mq:commit", onSaveEvent);
      el.removeEventListener("mq:source", onSourceEvent);
    };
  }, [key, save]);

  React.useEffect(() => {
    if (autoFocus) ref.current?.focus();
    // Only when first shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      const { revert } = session.end(el.innerHTML, "Escape");
      el.blur();
      if (revert) setKey((k) => k + 1);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent("mq:format-link"));
      return;
    }
    if (e.key === "Backspace" && !e.metaKey && !e.altKey && caretAtStart(el)) {
      const first = el.querySelector(BLOCK_SELECTOR) as HTMLElement | null;
      const block = caretBlock(el) ?? first;
      // A heading at the start becomes a paragraph first, as in any editor.
      if (block && /^H[1-6]$/.test(block.tagName)) {
        e.preventDefault();
        exec("formatBlock", "<p>");
        return;
      }
      // The first item of a list: the browser takes it out of the list.
      if (block?.closest("li")) return;
      if (onMergeBack) {
        e.preventDefault();
        const md = blockMarkdown(el);
        if (onMergeBack(md)) session.end(el.innerHTML, "Escape");
      }
      return;
    }
    if (e.key === " " && !e.shiftKey) {
      const sel = window.getSelection();
      const block = caretBlock(el);
      if (!sel?.isCollapsed || !block || sel.rangeCount === 0) return;
      const r = document.createRange();
      r.selectNodeContents(block);
      r.setEnd(sel.anchorNode!, sel.anchorOffset);
      const prefix = r.toString();
      const cmd = markdownShortcut(prefix);
      // Inside a list, "- " is just text.
      if (!cmd || block.closest("li")) return;
      e.preventDefault();
      sel.removeAllRanges();
      sel.addRange(r);
      exec("delete");
      exec(cmd.command, cmd.value);
    }
  };

  const onInput = (e: React.FormEvent<HTMLDivElement>) => {
    const ev = e.nativeEvent as InputEvent;
    if (ev.inputType !== "insertText" || ev.data !== "*") return;
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    if (!sel || !node || node.nodeType !== 3 || !sel.isCollapsed) return;
    const before = (node.textContent ?? "").slice(0, sel.anchorOffset);
    const m = inlineShortcut(before);
    if (!m) return;
    const r = document.createRange();
    r.setStart(node, m.start);
    r.setEnd(node, sel.anchorOffset);
    sel.removeAllRanges();
    sel.addRange(r);
    exec("insertText", m.inner);
    // Select what was just typed, format it, and carry on unformatted.
    const after = window.getSelection();
    const at = after?.anchorNode;
    if (!after || !at) return;
    const end = after.anchorOffset;
    const fmt = document.createRange();
    fmt.setStart(at, Math.max(0, end - m.inner.length));
    fmt.setEnd(at, end);
    after.removeAllRanges();
    after.addRange(fmt);
    exec(m.command);
    after.collapseToEnd();
    exec(m.command);
  };

  return (
    <div
      key={key}
      ref={ref}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label={label}
      data-rich-edit=""
      data-heading-level={headingLevel}
      data-placeholder={placeholder}
      {...rest}
      onFocus={(e) => {
        if (!session.active) session.begin(e.currentTarget.innerHTML);
        try {
          document.execCommand("defaultParagraphSeparator", false, "p");
        } catch {
          /* older engines: divs, which blockMarkdown reads as paragraphs */
        }
        rest.onFocus?.(e);
      }}
      onBlur={(e) => {
        // Into the format bar: still editing.
        const next = e.relatedTarget as HTMLElement | null;
        if (next?.closest?.("[data-format-bar]")) return;
        save(e.currentTarget);
      }}
      onKeyDown={(e) => {
        onKeyDown(e);
        rest.onKeyDown?.(e);
      }}
      onInput={onInput}
      onPaste={(e) => {
        e.preventDefault();
        exec("insertText", e.clipboardData.getData("text/plain"));
      }}
      onDrop={(e) => e.preventDefault()}
      className={cn(
        "prose-body -mx-1.5 px-1.5",
        EDITABLE,
        placeholder && "empty:before:pointer-events-none empty:before:text-muted empty:before:content-[attr(data-placeholder)]",
        className,
      )}
    >
      {children}
    </div>
  );
}
