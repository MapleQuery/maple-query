/**
 * Saving files from the notebook: a chart as PNG / SVG / CSV, and the
 * whole notebook through the document writers.
 */

import { chartCsv, renderChartSvg } from "@/lib/chart";
import type { ResolvedChart } from "@/lib/notebook";
import { rasterizeSvg } from "@/lib/report";

/**
 * A file name from a title: lower case, hyphens, at most 100 characters,
 * cut between words (never mid-word, never with "…").
 */
export function slugify(title: string, fallback = "notebook"): string {
  let safe = (title || fallback)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/…/g, "")
    .replace(/[^a-z0-9-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  if (safe.length > 100) safe = safe.slice(0, 101).replace(/-[^-]*$/, "");
  return safe || fallback;
}

/** Save `blob` as `<slugified title>.<ext>`, or under `name` as given. */
export function downloadBlob(blob: Blob, title: string, ext: string, name?: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name ?? `${slugify(title)}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked after the click has been handled: Safari reads the URL
  // asynchronously and a synchronous revoke downloads nothing.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The chart as a standalone image: title above, citation and notes
 * below, so it can be pasted anywhere and still say where it is from. */
export function framedChartSvg(chart: ResolvedChart, width = 880): string {
  return renderChartSvg(chart.model, {
    width,
    frame: {
      title: chart.title,
      subtitle: chart.subtitle,
      source: chart.source,
      notes: chart.notes,
    },
  });
}

const SIZE_RE = /width="(\d+)" height="(\d+)"/;

export async function downloadChart(
  chart: ResolvedChart,
  format: "png" | "svg" | "csv",
): Promise<boolean> {
  if (format === "csv") {
    // The byte-order mark tells Excel the file is UTF-8 (en dashes in
    // fiscal years, accents in names).
    downloadBlob(new Blob(["\uFEFF" + chartCsv(chart.model)], { type: "text/csv;charset=utf-8" }), chart.title, "csv");
    return true;
  }
  const svg = framedChartSvg(chart);
  if (!svg) return false;
  if (format === "svg") {
    downloadBlob(new Blob([svg], { type: "image/svg+xml" }), chart.title, "svg");
    return true;
  }
  const size = SIZE_RE.exec(svg);
  if (!size) return false;
  const raster = await rasterizeSvg(svg, Number(size[1]), Number(size[2]), 2);
  if (!raster) return false;
  downloadBlob(new Blob([raster.bytes as BlobPart], { type: "image/png" }), chart.title, "png");
  return true;
}

/** A chart as a framed PNG under a given file name (the Markdown export
 * refers to its charts by these names). */
export async function downloadChartPng(chart: ResolvedChart, file: string): Promise<boolean> {
  const svg = framedChartSvg(chart);
  const size = SIZE_RE.exec(svg);
  if (!svg || !size) return false;
  const raster = await rasterizeSvg(svg, Number(size[1]), Number(size[2]), 2);
  if (!raster) return false;
  downloadBlob(new Blob([raster.bytes as BlobPart], { type: "image/png" }), "", "png", file);
  return true;
}
