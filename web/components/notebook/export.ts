import { citedSources, sourceCitation } from "@/lib/turn-to-block";
import { renderChartSvg, svgToDataUri } from "@/lib/chart";
import { exportableBlocks, resolveChart } from "@/lib/notebook";
import { answerText, EDITED_NOTE, isAnswerEdited, originalAnswerText } from "@/lib/answer-edit";
import type { StoredNotebook, StoredNotebookBlockChart } from "@/lib/storage";
import type { DatasetTitleMap } from "@/lib/dataset-titles";

/**
 * Concatenate the notebook into a single Markdown document.
 *
 * Layout:
 *   - Prose blocks → their markdown verbatim
 *   - Query blocks →
 *       ### <question>
 *       _Scoped to: <datasets>_   (only when the block is scoped)
 *       <assistant text>
 *       ```sql
 *       <sql>
 *       ```
 *       | col1 | col2 |
 *       | ---- | ---- |
 *       | v1   | v2   |
 *       *Sources: <datasets>*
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

  // No "exported at" line: a timestamp is metadata about the act of
  // exporting rather than part of the piece, and it dates a document
  // that is about to be edited anyway.
  const parts: string[] = [];
  parts.push(`# ${nb.title || "Untitled notebook"}`);
  parts.push("");

  for (const b of blocks) {
    if (b.type === "prose") {
      parts.push(b.markdown.trim() || "_(empty prose)_");
      parts.push("");
    } else if (b.type === "chart") {
      // Resolved against every block, not just the exported ones: a
      // chart of a hidden query still belongs in the document if the
      // author put it there. Hiding the working-out is the point.
      const chart = chartMarkdown(b, nb);
      if (chart) {
        parts.push(chart);
        parts.push("");
      }
    } else {
      const name = (id: string): string =>
        b.result?.packageTitles?.[id] ?? titles?.[id] ?? id;
      parts.push(`### ${b.question || "(empty query)"}`);
      const answer = answerText(b).trim();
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
      if (b.result?.rows && b.result.rows.length > 0) {
        parts.push(rowsToMarkdownTable(b.result.rows.slice(0, 20)));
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
 * The block's chart as a Markdown image, or "" when it has none.
 *
 * An `![](data:image/svg+xml;base64,…)` image rather than inline SVG,
 * because the export is rendered by `react-markdown` with no raw-HTML
 * plugin: ordinary image syntax needs none. It draws from the same
 * `resolveChartSpec` the block does, so the report cannot show a
 * different chart from the screen.
 *
 * A viewer that refuses data URIs (GitHub strips them) shows no image
 * and still gets the table immediately below — the chart is an addition
 * to the export, never the only copy of the numbers.
 */
function chartMarkdown(block: StoredNotebookBlockChart, nb: StoredNotebook): string {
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
  const svg = renderChartSvg(chart.model, { width: 720 });
  if (!svg) return "";
  // Brackets and parens would terminate the image syntax early.
  const alt = chart.title.replace(/[[\]()]/g, "");
  return `${head}\n\n![${alt}](${svgToDataUri(svg)})\n\n${caption}`;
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
