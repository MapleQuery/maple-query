import { sourceCitation } from "@/lib/turn-to-block";
import {
  chartData,
  chartRenderOptions,
  renderChartSvg,
  resolveChartSpec,
  svgToDataUri,
  type ChartOverrides,
} from "@/lib/chart";
import { chartSource, exportableBlocks } from "@/lib/notebook";
import type { StoredNotebook } from "@/lib/storage";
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
      const source = chartSource(nb.blocks, b.sourceBlockId);
      const chart = chartMarkdown(source?.result?.rows ?? [], b.overrides);
      if (chart) {
        parts.push(chart);
        parts.push("");
      }
    } else {
      const name = (id: string): string =>
        b.result?.packageTitles?.[id] ?? titles?.[id] ?? id;
      parts.push(`### ${b.question || "(empty query)"}`);
      if (b.scopePackageIds && b.scopePackageIds.length > 0) {
        // A reader of the exported Markdown should be able to see what
        // a question was narrowed to; otherwise a scoped block reads as
        // an unaccountably specific answer.
        parts.push(`_Scoped to: ${b.scopePackageIds.map(name).join(", ")}_`);
        parts.push("");
      }
      if (b.result?.assistantText) {
        parts.push(b.result.assistantText.trim());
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
        ...(b.result?.sources ?? []).map((s) => `[${sourceCitation(s)}](${s.url})`),
      ];
      if (cited.length > 0) {
        parts.push(`_Sources: ${cited.join("; ")}_`);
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
function chartMarkdown(
  rows: Record<string, unknown>[],
  overrides: ChartOverrides | undefined,
): string {
  const spec = resolveChartSpec(rows, overrides);
  if (!spec) return "";
  const data = chartData(rows, spec);
  const options = chartRenderOptions(data, spec);
  const svg = renderChartSvg(data, spec, options);
  if (!svg) return "";
  const form = spec.type === "line" ? "Line chart" : "Bar chart";
  // Brackets and parens would terminate the image syntax early.
  const alt = `${form}: ${options.valueLabel ?? ""}`.replace(
    /[[\]()]/g,
    "",
  );
  return `![${alt}](${svgToDataUri(svg)})`;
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
