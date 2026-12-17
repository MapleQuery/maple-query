import { citedSources, sourceCitation } from "@/lib/turn-to-block";
import { altText } from "@/lib/chart";
import { exportableBlocks, resolveChart, type ResolvedChart } from "@/lib/notebook";
import { EDITED_NOTE, exportAnswerText, isAnswerEdited, originalAnswerText } from "@/lib/answer-edit";
import { documentSubtitleId, documentTitle, preparedLine, readableMoney, withoutArithmetic } from "@/lib/report";
import type { StoredNotebook, StoredNotebookBlockChart } from "@/lib/storage";
import type { DatasetTitleMap } from "@/lib/dataset-titles";
import { slugify } from "./download";

/** A chart the Markdown refers to, saved beside it as a PNG. */
export interface MarkdownChart {
  blockId: string;
  file: string;
  chart: ResolvedChart;
}

/**
 * The charts a Markdown export refers to, in order, with the file name
 * each is saved under: "<notebook>-chart-1.png". The export references
 * these files; it carries no image data itself.
 */
export function markdownCharts(nb: StoredNotebook): MarkdownChart[] {
  const base = slugify(documentTitle(nb));
  const out: MarkdownChart[] = [];
  for (const b of exportableBlocks(nb)) {
    if (b.type !== "chart") continue;
    const chart = resolveChart(b, nb.blocks);
    if (!chart || chart.model.type === "table") continue;
    out.push({ blockId: b.id, file: `${base}-chart-${out.length + 1}.png`, chart });
  }
  return out;
}

/**
 * Concatenate the notebook into a single Markdown document.
 *
 * Layout:
 *   - Title, then "Prepared <date>"
 *   - Prose blocks → their markdown verbatim
 *   - Query blocks →
 *       ### <question>
 *       <assistant text, without the agent's "Arithmetic:" working>
 *       ```sql
 *       <sql>
 *       ```
 *       *Sources: <datasets>*
 *   - Chart blocks → title, `![alt text](<notebook>-chart-N.png)`, notes
 *
 * The raw tool rows are not printed: the answer's own table and the
 * charts carry the figures, and the rows live in the notebook's data
 * view. Charts are PNG files saved next to the .md (see
 * `markdownCharts`), not base64 data in the text.
 *
 * Datasets are named by title where one is known — a reader of the
 * exported report has no way to look a UUID up. `titles` is the shared
 * cache; a block's own recorded titles win over it.
 */
export function exportNotebookAsMarkdown(
  nb: StoredNotebook,
  titles?: DatasetTitleMap,
): string {
  // Blocks the author marked as research are the notebook's working-out,
  // not the document. They are left out entirely rather than dimmed or
  // appended — an export is the finished piece.
  const blocks = exportableBlocks(nb);
  const chartFiles = new Map(markdownCharts(nb).map((c) => [c.blockId, c.file]));
  const subtitleId = documentSubtitleId(nb);

  const parts: string[] = [];
  parts.push(`# ${documentTitle(nb)}`);
  parts.push("");
  parts.push(`_${preparedLine()}_`);
  parts.push("");

  for (const b of blocks) {
    if (b.type === "prose") {
      parts.push(b.markdown.trim() || "_(empty prose)_");
      parts.push("");
    } else if (b.type === "chart") {
      // Resolved against every block, not just the exported ones: a
      // chart of a hidden query still belongs in the document if the
      // author put it there. Hiding the working-out is the point.
      const chart = chartMarkdown(b, nb, chartFiles.get(b.id));
      if (chart) {
        parts.push(chart);
        parts.push("");
      }
    } else {
      const name = (id: string): string =>
        b.result?.packageTitles?.[id] ?? titles?.[id] ?? id;
      if (b.id === subtitleId) parts.push(`_${b.question}_`, "");
      else parts.push(`### ${b.question || "(empty query)"}`);
      // Parts of the answer kept out of the export are left out.
      const answer = proseForExport(exportAnswerText(b)).trim();
      if (answer) {
        parts.push(answer);
        parts.push("");
      }
      if (b.result?.sql) {
        parts.push("```sql");
        parts.push(b.result.sql.trim());
        parts.push("```");
        parts.push("");
      }
      const cited = [
        ...(b.result?.packageIds ?? []).map(name),
        // Cited from the answer as returned: an edit cannot add or drop a source.
        ...citedSources(originalAnswerText(b), b.result?.sources ?? []).map((s) => `[${sourceCitation(s)}](${s.url})`),
      ];
      if (cited.length > 0) {
        parts.push(`_Sources: ${cited.join("; ")}_`);
        parts.push("");
      }
      if (isAnswerEdited(b)) {
        parts.push(`_${EDITED_NOTE}_`);
        parts.push("");
      }
    }
  }

  return parts.join("\n");
}

/**
 * An answer as a document reads it: no "Arithmetic:" working, large
 * dollar figures in words in running text (tables keep their figures),
 * and a run of citations as "([A](…); [B](…))" rather than "[A][B]".
 */
export function proseForExport(markdown: string): string {
  return withoutArithmetic(markdown)
    .split("\n")
    .map((line) => (/^\s*\|/.test(line) ? line : readableMoney(citationRuns(line))))
    .join("\n");
}

const CITATION = /\[\[([^\]]+)\]\(([^)\s]+)\)\]/g;

function citationRuns(line: string): string {
  return line.replace(/(?:\s*\[\[[^\]]+\]\([^)\s]+\)\])+/g, (run, offset: number) => {
    const links = Array.from(run.matchAll(CITATION)).map((m) => `[${m[1]}](${m[2]})`);
    const lead = offset === 0 ? "" : " ";
    return `${lead}(${links.join("; ")})`;
  });
}

/**
 * The block's chart in Markdown, or "" when it has none: its title, an
 * image reference to the PNG saved beside the document (with alt text
 * that says what the chart shows), and its notes and source line. A
 * chart drawn as a table is a Markdown table.
 */
function chartMarkdown(block: StoredNotebookBlockChart, nb: StoredNotebook, file: string | undefined): string {
  const chart = resolveChart(block, nb.blocks);
  if (!chart) return "";
  const caption = [...chart.notes, chart.source].map((l) => `_${l}_`).join("  \n");
  const head = `**${chart.title}**${chart.subtitle ? `  \n${chart.subtitle}` : ""}`;
  if (chart.model.type === "table") {
    const rows = chart.model.categories.map((c, i) => {
      const row: Record<string, unknown> = { [chart.model.categoryLabel]: c.label + (c.flag ? "*" : "") };
      for (const s of chart.model.series) row[s.label] = s.values[i];
      return row;
    });
    return `${head}\n\n${rowsToMarkdownTable(rows)}\n\n${caption}`;
  }
  if (!file) return "";
  // Brackets would end the alt text early.
  const alt = altText(chart.model, chart.title).replace(/[[\]]/g, "");
  return `${head}\n\n![${alt}](${file})\n\n${caption}`;
}

function rowsToMarkdownTable(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const cols = Object.keys(rows[0] ?? {});
  const escape = (v: unknown): string => {
    if (v == null) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  };
  const header = `| ${cols.join(" | ")} |`;
  const rule = `| ${cols.map(() => "---").join(" | ")} |`;
  const body = rows
    .map((r) => `| ${cols.map((c) => escape(r[c])).join(" | ")} |`)
    .join("\n");
  return `${header}\n${rule}\n${body}`;
}
