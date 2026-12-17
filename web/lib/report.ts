/**
 * The notebook as a document, independent of what it will be written to.
 *
 * PDF and Word are both *built*, not printed — a page laid out by a
 * generator rather than a browser screenshot of the app. They want the
 * same things (a heading is a heading, a table has columns, a chart is an
 * image) and they want them in different APIs, so the traversal happens
 * once here and each writer only translates.
 *
 * That split is the point. The previous PDF was the Markdown export fed
 * through the browser's print dialog, which meant the output carried the
 * browser's own header and footer, paginated like a web page, and — the
 * failure that made it unusable — printed before its images had decoded,
 * so every chart came out as a broken-image icon. None of those are
 * fixable inside a print stylesheet. They are all consequences of not
 * building the document.
 */

import { citedSources, sourceCitation } from "./turn-to-block";
import { modelFormatter, renderChartSvg } from "./chart";
import { withEmbeddedFonts } from "./export-fonts";
import { exportableBlocks, resolveChart } from "./notebook";
import { answerText, EDITED_NOTE, exportAnswerText, isAnswerEdited, originalAnswerText } from "./answer-edit";
import { titleRepeatsQuestion } from "./titles";
import { cellText as fieldCellText, formatNumber, isNoiseField, profileFields } from "./fields";
import { readableMoney } from "./readable-money";
import type { DatasetTitleMap } from "./dataset-titles";
import type { StoredNotebook } from "./storage";

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface ReportRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  mono?: boolean;
  /** `#rrggbb`. */
  color?: string;
  /** Multiplier on the body size, from the prose vocabulary. */
  scale?: number;
  /** A hyperlink target. */
  link?: string;
}

export type ReportNode =
  | { kind: "title"; text: string }
  | { kind: "heading"; level: 1 | 2 | 3; runs: ReportRun[] }
  | { kind: "paragraph"; runs: ReportRun[] }
  /** A run of list items. Ordered lists keep their numbers in every
   * format: "1." in the answer is "1." in the PDF and in Word. */
  | { kind: "list"; ordered: boolean; start: number; items: ReportRun[][] }
  | { kind: "code"; lines: string[] }
  | { kind: "note"; text: string }
  | {
      kind: "table";
      columns: string[];
      rows: string[][];
      /** e.g. "Showing first 20 of 103 rows." */
      note?: string;
    }
  | {
      kind: "chart";
      svg: string;
      width: number;
      height: number;
      /** Printed as text around the image, so it is selectable and
       * searchable in the document. */
      title: string;
      subtitle?: string;
      /** Notes, then the "Source: …" line. */
      caption: string[];
    };

export interface Report {
  title: string;
  /** "Prepared December 17, 2026": under the title in every format. */
  prepared: string;
  nodes: ReportNode[];
}

// ---------------------------------------------------------------------------
// Shared text rules for every export
// ---------------------------------------------------------------------------

/**
 * The document's headline, whole. A notebook opened from a question is
 * titled with the question cut at 60 characters and an ellipsis; the
 * headline of an export is the full question, never "…".
 */
export function documentTitle(nb: StoredNotebook): string {
  const title = (nb.title || "Untitled notebook").trim();
  if (!/…$/.test(title)) return title;
  const stem = title.slice(0, -1).trimEnd();
  const q = nb.blocks.find((b) => b.type === "query" && b.question.trim().startsWith(stem));
  return q && q.type === "query" ? q.question.trim() : stem;
}

/** The question block printed as the document's subtitle: the first
 * block, when it is a question saying what the title says. */
export function documentSubtitleId(nb: StoredNotebook): string | null {
  const first = nb.blocks[0];
  return first && first.type === "query" && !first.hidden && titleRepeatsQuestion(nb.title, first.question) ? first.id : null;
}

/** "Prepared December 17, 2026". */
export function preparedLine(date: Date = new Date()): string {
  return `Prepared ${date.toLocaleDateString("en-CA", { day: "numeric", month: "long", year: "numeric", timeZone: "America/Toronto" })}`;
}

/**
 * The agent's working ("Arithmetic: Q1 = 0 + 0 = $0.00; …") is evidence,
 * kept in the notebook's data view; a document reads without it. The
 * sentence goes, with the citations that close it.
 */
export function withoutArithmetic(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) =>
      line.replace(
        /\s*\bArithmetic:[\s\S]*?(?:\.(?=\s+[A-Z(]|\s*$|\[)|$)(?:\s*\[\[[^\]]*\]\([^)]*\)\])*/g,
        "",
      ),
    )
    .filter((line, i, all) => line.trim() !== "" || all[i - 1]?.trim() !== "")
    .join("\n");
}

export { readableMoney, bigMoney } from "./readable-money";

// ---------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------

const SPAN_RE = /<span style="([^"]*)">([\s\S]*?)<\/span>/g;
const COLOR_DECL_RE = /color:\s*(#[0-9a-f]{6})/i;
const SIZE_DECL_RE = /font-size:\s*(\d+(?:\.\d+)?)em/i;

/**
 * Markdown inline → runs.
 *
 * Deliberately small: bold, italics, inline code, and the styled span
 * `lib/prose.ts` writes. Anything else stays literal text, which is the
 * honest outcome for a converter that does not claim to be a Markdown
 * engine — a half-supported construct rendering as mangled text is worse
 * than one rendering as itself.
 */
export function parseInline(source: string): ReportRun[] {
  const runs: ReportRun[] = [];

  const pushStyled = (input: string, base: Partial<ReportRun>): void => {
    // Links first: "[open.canada.ca](https://…)" becomes the words,
    // linked, rather than the raw Markdown in the document. An answer
    // cites with nested brackets ("[[PM](…)]"); the outer pair drops,
    // and a run of citations reads "(A; B; C)" rather than "ABC".
    const linkRe = /\[\[([^\]]+)\]\(([^)\s]+)\)\]|\[([^\]]+)\]\(([^)\s]+)\)/g;
    let at = 0;
    let lm: RegExpExecArray | null;
    let inCitations = false;
    const closeCitations = () => {
      if (inCitations) runs.push({ ...base, text: ")" });
      inCitations = false;
    };
    while ((lm = linkRe.exec(input)) !== null) {
      const between = input.slice(at, lm.index);
      const citation = lm[1] !== undefined;
      if (between) {
        closeCitations();
        pushPlain(between, base);
      }
      const label = lm[1] ?? lm[3];
      const href = lm[2] ?? lm[4];
      if (citation) {
        const prev = runs.at(-1)?.text ?? "";
        if (inCitations) runs.push({ ...base, text: "; " });
        else runs.push({ ...base, text: /\s$/.test(prev) || prev === "" ? "(" : " (" });
        inCitations = true;
      } else {
        closeCitations();
      }
      pushPlain(label, /^https?:\/\//.test(href) ? { ...base, link: href } : base);
      at = lm.index + lm[0].length;
    }
    closeCitations();
    if (at < input.length) pushPlain(input.slice(at), base);
  };

  const pushPlain = (text: string, base: Partial<ReportRun>): void => {
    // Bold before italics: `**` must not be read as two `*`.
    const pattern = /(\*\*|__)(.+?)\1|(\*|_)(.+?)\3|`([^`]+)`/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      if (m.index > last) {
        runs.push({ ...base, text: text.slice(last, m.index) });
      }
      if (m[2] !== undefined) {
        runs.push({ ...base, text: m[2], bold: true });
      } else if (m[4] !== undefined) {
        runs.push({ ...base, text: m[4], italic: true });
      } else if (m[5] !== undefined) {
        runs.push({ ...base, text: m[5], mono: true });
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) runs.push({ ...base, text: text.slice(last) });
  };

  let cursor = 0;
  let span: RegExpExecArray | null;
  SPAN_RE.lastIndex = 0;
  while ((span = SPAN_RE.exec(source)) !== null) {
    if (span.index > cursor) pushStyled(source.slice(cursor, span.index), {});
    const base: Partial<ReportRun> = {};
    const color = COLOR_DECL_RE.exec(span[1]);
    if (color) base.color = color[1];
    const size = SIZE_DECL_RE.exec(span[1]);
    if (size) base.scale = Number(size[1]);
    pushStyled(span[2], base);
    cursor = span.index + span[0].length;
  }
  if (cursor < source.length) pushStyled(source.slice(cursor), {});

  return runs.filter((r) => r.text !== "");
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

const SVG_SIZE_RE = /width="(\d+)"\s+height="(\d+)"/;

/**
 * Walk the notebook into a document.
 *
 * Hidden blocks are already gone by the time anything is emitted, and no
 * export carries an "exported at" line: a timestamp is metadata about the
 * act of exporting, not part of the piece, and it dates a document that
 * is about to be edited anyway.
 */
export function buildReport(
  nb: StoredNotebook,
  titles?: DatasetTitleMap,
): Report {
  const nodes: ReportNode[] = [];
  const push = (n: ReportNode) => nodes.push(n);
  const exported = exportableBlocks(nb);
  const charted = new Set(exported.filter((b) => b.type === "chart").map((b) => (b.type === "chart" ? b.sourceBlockId : "")));
  const subtitleId = documentSubtitleId(nb);

  for (const b of exported) {
    if (b.type === "prose") {
      markdownNodes(b.markdown, push, { headingFloor: 1, prose: false });
      continue;
    }

    if (b.type === "chart") {
      // Resolved against every block, not just the exported ones: a
      // chart of a hidden question still belongs in the document.
      const chart = resolveChart(b, nb.blocks);
      if (!chart) continue;
      const caption = [...chart.notes, chart.source];
      if (chart.model.type === "table") {
        push({ kind: "heading", level: 3, runs: [{ text: chart.title }] });
        if (chart.subtitle) push({ kind: "note", text: chart.subtitle });
        push({
          kind: "table",
          columns: [chart.model.categoryLabel, ...chart.model.series.map((x) => x.label)],
          rows: (() => {
            const fmt = modelFormatter(chart.model);
            return chart.model.categories.map((c, i) => [
              `${c.label}${c.flag ? "*" : ""}`,
              ...chart.model.series.map((x) => (x.values[i] === null ? "—" : fmt(x.values[i] as number))),
            ]);
          })(),
          note: caption.join(" "),
        });
        continue;
      }
      const svg = renderChartSvg(chart.model, { width: CHART_WIDTH });
      const size = svg ? SVG_SIZE_RE.exec(svg) : null;
      if (svg && size) {
        push({
          kind: "chart",
          svg,
          width: Number(size[1]),
          height: Number(size[2]),
          title: chart.title,
          subtitle: chart.subtitle || undefined,
          caption,
        });
      }
      continue;
    }

    const name = (id: string): string => b.result?.packageTitles?.[id] ?? titles?.[id] ?? id;

    // Under a title that says the same thing, the question is the
    // document's subtitle, not a second heading with the same words.
    if (b.id === subtitleId) push({ kind: "paragraph", runs: parseInline(b.question).map((r) => ({ ...r, italic: true })) });
    else push({ kind: "heading", level: 2, runs: parseInline(b.question || "(empty question)") });
    // Parts of the answer kept out of the export are left out here.
    const answer = withoutArithmetic(exportAnswerText(b)).trim();
    // A table kept out of the export still counts as the answer's own
    // table: its rows are not brought back in another form.
    const answerHasTable = /^\s*\|.*\|\s*$/m.test(answerText(b));
    if (answer) markdownNodes(answer, push, { headingFloor: 3, prose: true });
    // The rows behind the answer, when nothing else on the page shows
    // them: no chart of this question and no table in the answer.
    const rows = b.result?.rows ?? [];
    if (rows.length > 0 && !charted.has(b.id) && !answerHasTable) push(rowsTable(rows));
    if (b.result?.sql) push({ kind: "code", lines: b.result.sql.trim().split("\n") });
    const cited = [
      // Cited from the answer as returned: an edit cannot add or drop a source.
      // A share snapshot's sources were cited and frozen when it was made (lib/share.ts).
      ...(b.shared ? (b.result?.sources ?? []) : citedSources(originalAnswerText(b), b.result?.sources ?? [])).map(
        (src) => `${sourceCitation(src)}, ${src.url}`,
      ),
      ...(b.result?.packageIds ?? []).map(name),
    ];
    if (cited.length > 0) push({ kind: "note", text: `Sources: ${cited.join("; ")}` });
    if (isAnswerEdited(b)) push({ kind: "note", text: EDITED_NOTE });
  }

  return { title: documentTitle(nb), prepared: preparedLine(), nodes };
}

/** Charts are drawn at this width and placed at the page's text width. */
const CHART_WIDTH = 560;

/**
 * Markdown → nodes: headings, bullets, numbered items, paragraphs and
 * GFM tables. An answer that arrives with a table is exported with a
 * table, not with lines of pipes.
 */
function markdownNodes(
  markdown: string,
  push: (n: ReportNode) => void,
  opts: { headingFloor: 1 | 2 | 3; prose: boolean },
): void {
  const lines = markdown.split("\n");
  // Running text from an answer: "$35,461,551,745.10" reads "$35.5 billion".
  const inline = (s: string) => parseInline(opts.prose ? readableMoney(s) : s);
  let list: Extract<ReportNode, { kind: "list" }> | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    // A blank line between items does not end a list.
    if (!trimmed) continue;
    const item = /^(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(trimmed);
    if (!item || (list && list.ordered !== !item[1])) {
      if (list) push(list);
      list = null;
    }
    if (item) {
      if (!list) list = { kind: "list", ordered: !item[1], start: item[2] ? Number(item[2]) : 1, items: [] };
      list.items.push(inline(item[3]));
      continue;
    }
    if (/^\|.*\|$/.test(trimmed) && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
      const split = (l: string) =>
        l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => stripInline(c.trim()));
      const columns = split(trimmed);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        // Every row as wide as the header, as GFM renders it: answers
        // sometimes add a trailing citation cell, and pdfmake never
        // settles a table whose rows are wider than its columns.
        const cells = split(lines[i]).slice(0, columns.length);
        while (cells.length < columns.length) cells.push("");
        rows.push(cells);
        i += 1;
      }
      i -= 1;
      push({ kind: "table", columns, rows });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(3, Math.max(opts.headingFloor, heading[1].length)) as 1 | 2 | 3;
      push({ kind: "heading", level, runs: parseInline(heading[2]) });
      continue;
    }
    // A paragraph set wholly in italics ("_Coverage: [table](url), …_")
    // stays italic even with links inside, which the inline pass splits.
    const italic = /^(?:_([^_].*)_|\*([^*].*)\*)$/.exec(trimmed);
    if (italic) {
      push({ kind: "paragraph", runs: inline(italic[1] ?? italic[2]).map((r) => ({ ...r, italic: true })) });
      continue;
    }
    push({ kind: "paragraph", runs: inline(trimmed) });
  }
  if (list) push(list);
}

/**
 * A column of figures ($, %, digits, "$1.8 billion"), so it is set flush
 * right. Most cells decide, not every cell: one cell edited to words
 * ("about $1.8 billion", "n/a") must not flip the column's alignment.
 */
export function numericColumn(rows: string[][], ci: number): boolean {
  const cells = rows.map((r) => (r[ci] ?? "").trim()).filter((c) => c && c !== "—");
  if (cells.length === 0) return false;
  const figure = /^[-−+]?(?:C?\$)?\s?[\d,.]+\s?(%|[KMBT]|thousand|million|billion|trillion)?\*?$/i;
  return cells.filter((c) => figure.test(c)).length / cells.length >= 0.7;
}

/** "**$703.2M**" → "$703.2M"; "[PM](url)" → "PM". For table cells. */
function stripInline(s: string): string {
  return parseInline(s)
    .map((r) => r.text)
    .join("");
}

/** A result's rows as a readable table: plain headers, dollars
 * formatted, noise columns dropped, at most six columns and 20 rows. */
function rowsTable(all: Record<string, unknown>[]): ReportNode {
  const fields = profileFields(all);
  const keep = fields.filter((f) => !isNoiseField(f, fields) && f.kind !== "id").slice(0, 6);
  const rows = all.slice(0, 20);
  const notes: string[] = [];
  if (all.length > rows.length) notes.push(`First ${rows.length} of ${all.length} rows.`);
  if (keep.length < fields.length) notes.push(`${fields.length - keep.length} more columns in the notebook.`);
  return {
    kind: "table",
    columns: keep.map((f) => f.label),
    rows: rows.map((row) =>
      keep.map((f) => {
        const v = row[f.name];
        if (f.kind === "measure" && typeof v === "number") return formatNumber(v, f.money);
        return fieldCellText(v);
      }),
    ),
    note: notes.length > 0 ? notes.join(" ") : undefined,
  };
}

// ---------------------------------------------------------------------------
// Shared typography
// ---------------------------------------------------------------------------

/**
 * One type scale for both writers, in points, so a Word document and a
 * PDF of the same notebook are recognisably the same piece.
 */
export const REPORT_TYPE = {
  body: 11,
  title: 24,
  h1: 17,
  h2: 14,
  h3: 12,
  code: 9,
  note: 9,
} as const;

export const REPORT_COLOR = {
  ink: "#13181B",
  body: "#2D3942",
  muted: "#5C6B75",
  hairline: "#D3DADD",
  soft: "#F4F6F8",
  link: "#1F5F99",
} as const;

/** `docx` wants `RRGGBB`; the model and pdfmake both use `#rrggbb`. */
export function bareHex(hex: string): string {
  return hex.replace("#", "").toUpperCase();
}

/**
 * Rasterise a chart SVG to PNG bytes.
 *
 * Both writers embed raster images: `docx` accepts SVG only alongside a
 * fallback and Word's own support is uneven, and pdfmake takes data URIs.
 * The chart SVG is self-contained — no external fonts or images — which
 * is what makes it safe to draw through a canvas without tainting it.
 *
 * Waits for `decode()` rather than `onload`, because a decoded image is
 * the actual precondition for drawing one. Getting that wrong is what
 * put broken-image icons in the printed PDF.
 */
export async function rasterizeSvg(
  svg: string,
  width: number,
  height: number,
  scale = 2,
): Promise<{ dataUri: string; bytes: Uint8Array } | null> {
  // Plex goes inside the SVG: an image drawn to a canvas cannot see
  // the page's web fonts.
  const blob = new Blob([await withEmbeddedFonts(svg)], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.width = width;
    image.height = height;
    image.src = url;
    await image.decode();

    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    const dataUri = canvas.toDataURL("image/png");
    const base64 = dataUri.slice(dataUri.indexOf(",") + 1);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { dataUri, bytes };
  } catch {
    // A chart that will not rasterise must not take the export with it.
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
