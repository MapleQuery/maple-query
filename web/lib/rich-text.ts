/**
 * The one formatting vocabulary for everything typed in a notebook:
 * answer text and text blocks alike. The format bar and the Markdown
 * shortcuts both decide here what a command does; the editor
 * (`components/notebook/rich-editable.tsx`) carries it out with the
 * browser's own editing commands and writes the result back to Markdown
 * (`blockMarkdown` in `lib/answer-edit.ts`).
 *
 * Pure, so the rules are tested without a browser.
 */

export type FormatCommand = "bold" | "italic" | "link" | "bulleted" | "numbered" | "heading";

export const FORMAT_COMMANDS: { id: FormatCommand; label: string; keys?: string }[] = [
  { id: "bold", label: "Bold", keys: "Meta+B" },
  { id: "italic", label: "Italic", keys: "Meta+I" },
  { id: "link", label: "Link", keys: "Meta+K" },
  { id: "bulleted", label: "Bulleted list" },
  { id: "numbered", label: "Numbered list" },
  { id: "heading", label: "Heading" },
];

/** What is under the caret, read from the editor. */
export interface FormatState {
  bold: boolean;
  italic: boolean;
  /** The link's address when the caret is in one. */
  link: string | null;
  list: "ul" | "ol" | null;
  /** The heading level of the line the caret is on, or 0. */
  heading: number;
}

export const EMPTY_FORMAT: FormatState = { bold: false, italic: false, link: null, list: null, heading: 0 };

/** A browser editing command (`document.execCommand`). */
export interface EditCommand {
  command: string;
  value?: string;
}

/** True when the button for `cmd` shows as on. */
export function isActive(cmd: FormatCommand, state: FormatState): boolean {
  switch (cmd) {
    case "bold":
      return state.bold;
    case "italic":
      return state.italic;
    case "link":
      return state.link !== null;
    case "bulleted":
      return state.list === "ul";
    case "numbered":
      return state.list === "ol";
    case "heading":
      return state.heading > 0;
  }
}

/**
 * The editing command a format-bar button runs. Buttons toggle: a
 * heading goes back to a paragraph, a list item back to a line, a link
 * is removed. `link` needs an address (`url`); without one it returns
 * null and the bar asks for it.
 */
export function commandFor(
  cmd: FormatCommand,
  state: FormatState,
  opts: { headingLevel: number; url?: string },
): EditCommand | null {
  switch (cmd) {
    case "bold":
      return { command: "bold" };
    case "italic":
      return { command: "italic" };
    case "bulleted":
      return { command: "insertUnorderedList" };
    case "numbered":
      return { command: "insertOrderedList" };
    case "heading":
      return { command: "formatBlock", value: state.heading > 0 ? "<p>" : `<h${opts.headingLevel}>` };
    case "link": {
      if (state.link !== null) return { command: "unlink" };
      const url = opts.url ? normalizeLinkUrl(opts.url) : null;
      return url ? { command: "createLink", value: url } : null;
    }
  }
}

/**
 * An address typed into the link box, as a link: "statcan.gc.ca" gets
 * https://; only http(s) and mailto are links. Anything else (a
 * `javascript:` address, words) is null.
 */
export function normalizeLinkUrl(input: string): string | null {
  const t = input.trim();
  if (!t || /\s/.test(t)) return null;
  if (/^(https?:\/\/|mailto:)/i.test(t)) return /^mailto:/i.test(t) || /^https?:\/\/[^/\s]+\.[^/\s]+/i.test(t) ? t : null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[\w-]+\.[\w.-]+(:\d+)?(\/|$)/i.test(t)) return null;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/i.test(t)) return `https://${t}`;
  return null;
}

/**
 * Markdown typed at the start of a line, converted as the space after
 * it is typed: "#"–"###" a heading, "-" "*" "+" a bulleted list, "1." a
 * numbered list. `prefix` is the line's text before the caret.
 */
export function markdownShortcut(prefix: string): EditCommand | null {
  const p = prefix.replace(/\u00a0/g, " ");
  const h = /^(#{1,3})$/.exec(p);
  if (h) return { command: "formatBlock", value: `<h${h[1].length}>` };
  if (/^[-*+]$/.test(p)) return { command: "insertUnorderedList" };
  if (/^\d{1,3}[.)]$/.test(p)) return { command: "insertOrderedList" };
  return null;
}

/**
 * `**bold**` or `*italic*` just closed at the caret: what to turn into
 * formatting. `before` is the text before the caret in its text node.
 */
export function inlineShortcut(before: string): { start: number; inner: string; command: "bold" | "italic" } | null {
  const bold = /(?:^|[^*\\])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/.exec(before);
  if (bold) return { start: before.length - bold[1].length - 4, inner: bold[1], command: "bold" };
  const italic = /(?:^|[^*\\])\*([^*\s](?:[^*]*[^*\s])?)\*$/.exec(before);
  if (italic) return { start: before.length - italic[1].length - 2, inner: italic[1], command: "italic" };
  return null;
}
