/**
 * The notebook as a generated PDF.
 *
 * This replaces printing the app through the browser's print dialog. That
 * approach produced a document with the browser's own date/URL furniture
 * in the margins, web-page pagination, and — because `print()` fired
 * before the chart data URIs had decoded — a broken-image icon where
 * every chart should have been. Those are not print-stylesheet problems;
 * they follow from not building the document.
 *
 * pdfmake takes a declarative definition and does the parts that are
 * genuinely hard: line breaking, page breaking, keeping a table header
 * with its rows, measuring column widths. What is left is a translation
 * from `lib/report.ts`'s model, which is the same model the Word writer
 * consumes, so the two outputs cannot drift.
 */

import { loadFace, toBase64 } from "@/lib/export-fonts";
import {
  REPORT_COLOR,
  REPORT_TYPE,
  numericColumn,
  rasterizeSvg,
  type Report,
  type ReportNode,
  type ReportRun,
} from "@/lib/report";

/** A4 minus generous margins, in points — the usable text column. */
const CONTENT_WIDTH = 595.28 - 64 * 2;

type PdfContent = Record<string, unknown>;

function runsToText(runs: ReportRun[]): PdfContent[] {
  return runs.map((r) => ({
    text: r.text,
    ...(r.bold ? { bold: true } : {}),
    ...(r.italic ? { italics: true } : {}),
    ...(r.color ? { color: r.color } : {}),
    ...(r.link ? { link: r.link, color: REPORT_COLOR.link, decoration: "underline", decorationColor: REPORT_COLOR.hairline } : {}),
    ...(r.scale
      ? { fontSize: Math.round(REPORT_TYPE.body * r.scale * 10) / 10 }
      : {}),
  }));
}

export async function exportNotebookAsPdf(report: Report): Promise<Blob> {
  // IBM Plex Sans, the app's one typeface, embedded from public/fonts
  // (lib/export-fonts.ts). If any face fails to load, the document falls
  // back to pdfmake's bundled Roboto rather than failing.
  //
  // Fonts are registered on the module, not passed in the definition: a
  // `fonts` key on the document definition is silently ignored, which
  // surfaces only as "font not defined" at layout time. Roboto comes from
  // the `build/fonts` bundle that exports a `{ vfs, fonts }` pair;
  // `build/vfs_fonts` is a bare map whose shape changed across releases.
  const [pdfMakeModule, faces] = await Promise.all([
    import("pdfmake/build/pdfmake"),
    Promise.all((["Regular", "Bold", "Italic", "BoldItalic"] as const).map(loadFace)),
  ]);
  const pdfMake = (pdfMakeModule.default ?? pdfMakeModule) as {
    addVirtualFileSystem: (vfs: Record<string, string>) => void;
    addFonts: (fonts: Record<string, Record<string, string>>) => void;
    // `getBlob` resolves a promise; it does not take a callback. The
    // callback form silently never settles, which reads as a click that
    // did nothing rather than as an error.
    createPdf: (def: unknown) => { getBlob: () => Promise<Blob> };
  };

  let font = "IBMPlexSans";
  if (faces.every((f) => f !== null)) {
    const [regular, bold, italic, boldItalic] = faces as Uint8Array[];
    pdfMake.addVirtualFileSystem({
      "IBMPlexSans-Regular.ttf": toBase64(regular),
      "IBMPlexSans-Bold.ttf": toBase64(bold),
      "IBMPlexSans-Italic.ttf": toBase64(italic),
      "IBMPlexSans-BoldItalic.ttf": toBase64(boldItalic),
    });
    pdfMake.addFonts({
      IBMPlexSans: {
        normal: "IBMPlexSans-Regular.ttf",
        bold: "IBMPlexSans-Bold.ttf",
        italics: "IBMPlexSans-Italic.ttf",
        bolditalics: "IBMPlexSans-BoldItalic.ttf",
      },
    });
  } else {
    const robotoModule = await import("pdfmake/build/fonts/Roboto.js");
    const roboto = ((robotoModule as { default?: unknown }).default ?? robotoModule) as {
      vfs: Record<string, string>;
      fonts: Record<string, Record<string, string>>;
    };
    pdfMake.addVirtualFileSystem(roboto.vfs);
    pdfMake.addFonts(roboto.fonts);
    font = "Roboto";
  }

  // Charts rasterise before the definition is built: pdfmake resolves
  // images synchronously, so every one has to be bytes by then.
  const images = new Map<ReportNode, { dataUri: string; width: number }>();
  await Promise.all(
    report.nodes.map(async (node) => {
      if (node.kind !== "chart") return;
      const raster = await rasterizeSvg(node.svg, node.width, node.height);
      if (raster) {
        images.set(node, {
          dataUri: raster.dataUri,
          width: Math.min(CONTENT_WIDTH, node.width),
        });
      }
    }),
  );

  return pdfMake.createPdf(pdfDocument(report, images, font)).getBlob();
}

/**
 * The pdfmake definition for a report, charts already rasterised. Kept
 * apart from the writer so its rules (numbered lists, headings kept with
 * their text, the full headline and date) are tested without a browser.
 */
export function pdfDocument(
  report: Report,
  images: Map<ReportNode, { dataUri: string; width: number }>,
  font = "IBMPlexSans",
): Record<string, unknown> {
  const content: PdfContent[] = [
    // The whole headline, never cut with "…".
    { text: report.title, style: "title" },
    { text: report.prepared, style: "prepared" },
  ];

  for (const node of report.nodes) {
    switch (node.kind) {
      case "title":
        content.push({ text: node.text, style: "title" });
        break;
      case "heading":
        content.push({
          text: runsToText(node.runs),
          style: `h${node.level}`,
          // Read by `pageBreakBefore`: a heading never ends a page.
          headlineLevel: node.level,
        });
        break;
      case "paragraph":
        content.push({ text: runsToText(node.runs), style: "body" });
        break;
      case "list":
        content.push({
          ...(node.ordered ? { ol: node.items.map((runs) => ({ text: runsToText(runs) })), start: node.start } : { ul: node.items.map((runs) => ({ text: runsToText(runs) })) }),
          style: "body",
        });
        break;
      case "note":
        content.push({ text: node.text, style: "note" });
        break;
      case "code":
        content.push({
          table: {
            widths: ["*"],
            body: [
              [
                {
                  text: node.lines.join("\n"),
                  style: "code",
                  margin: [6, 5, 6, 5],
                },
              ],
            ],
          },
          layout: {
            hLineWidth: () => 0.5,
            vLineWidth: () => 0.5,
            hLineColor: () => REPORT_COLOR.hairline,
            vLineColor: () => REPORT_COLOR.hairline,
            fillColor: () => REPORT_COLOR.soft,
          },
          margin: [0, 0, 0, 10],
        });
        break;
      case "table": {
        content.push({
          table: {
            headerRows: 1,
            keepWithHeaderRows: 1,
            // Even columns: a data table reads as a grid, and pdfmake's
            // auto sizing collapses a long text column against a short
            // numeric one.
            widths: node.columns.map(() => "*"),
            body: [
              node.columns.map((c, ci) => ({
                text: c,
                style: "th",
                ...(numericColumn(node.rows, ci) ? { alignment: "right" } : {}),
              })),
              ...node.rows.map((row) =>
                row.map((cell, ci) => ({
                  text: cell,
                  style: "td",
                  // Figures line up on their last digit.
                  ...(numericColumn(node.rows, ci) ? { alignment: "right" } : {}),
                })),
              ),
            ],
          },
          layout: {
            hLineWidth: (i: number) => (i === 1 ? 1 : 0.5),
            vLineWidth: () => 0,
            hLineColor: () => REPORT_COLOR.hairline,
            paddingTop: () => 4,
            paddingBottom: () => 4,
            paddingLeft: () => 0,
            paddingRight: () => 8,
            fillColor: (i: number) =>
              i === 0 ? REPORT_COLOR.soft : null,
          },
          margin: [0, 0, 0, node.note ? 3 : 12],
        });
        if (node.note) content.push({ text: node.note, style: "note" });
        break;
      }
      case "chart": {
        const image = images.get(node);
        if (!image) break;
        // One unbreakable stack: a chart never lands on a page without
        // its title, or its source on the next page.
        content.push({
          unbreakable: true,
          margin: [0, 8, 0, 14],
          stack: [
            { text: node.title, style: "chartTitle" },
            ...(node.subtitle ? [{ text: node.subtitle, style: "chartSubtitle" }] : []),
            { image: image.dataUri, width: image.width, margin: [0, 6, 0, 6] },
            ...node.caption.map((line) => ({ text: line, style: "caption" })),
          ],
        });
        break;
      }
    }
  }

  const definition = {
    info: { title: report.title, creator: "MapleQuery" },
    // Orphan control: a heading left alone at the foot of a page, or
    // with only the first line of what follows, moves to the next page.
    pageBreakBefore: (
      node: { headlineLevel?: number; startPosition?: { verticalRatio?: number } },
      nodes: { getFollowingNodesOnPage: () => unknown[] },
    ) => !!node.headlineLevel && (nodes.getFollowingNodesOnPage().length === 0 || (node.startPosition?.verticalRatio ?? 0) > 0.88),
    pageSize: "A4",
    pageMargins: [64, 56, 64, 56],
    defaultStyle: {
      font,
      fontSize: REPORT_TYPE.body,
      color: REPORT_COLOR.body,
      lineHeight: 1.35,
    },
    styles: {
      title: {
        fontSize: REPORT_TYPE.title,
        bold: true,
        color: REPORT_COLOR.ink,
        lineHeight: 1.15,
        margin: [0, 0, 0, 4],
      },
      prepared: {
        fontSize: REPORT_TYPE.note,
        color: REPORT_COLOR.muted,
        margin: [0, 0, 0, 16],
      },
      h1: {
        fontSize: REPORT_TYPE.h1,
        bold: true,
        color: REPORT_COLOR.ink,
        margin: [0, 14, 0, 6],
      },
      h2: {
        fontSize: REPORT_TYPE.h2,
        bold: true,
        color: REPORT_COLOR.ink,
        margin: [0, 12, 0, 5],
      },
      h3: {
        fontSize: REPORT_TYPE.h3,
        bold: true,
        color: REPORT_COLOR.ink,
        margin: [0, 10, 0, 4],
      },
      body: { margin: [0, 0, 0, 8] },
      chartTitle: {
        fontSize: REPORT_TYPE.h3 + 1,
        bold: true,
        color: REPORT_COLOR.ink,
      },
      chartSubtitle: {
        fontSize: REPORT_TYPE.note + 0.5,
        color: REPORT_COLOR.muted,
      },
      caption: {
        fontSize: REPORT_TYPE.note - 0.5,
        color: REPORT_COLOR.muted,
        lineHeight: 1.25,
      },
      note: {
        fontSize: REPORT_TYPE.note,
        color: REPORT_COLOR.muted,
        italics: true,
        margin: [0, 0, 0, 10],
      },
      code: {
        fontSize: REPORT_TYPE.code,
        color: REPORT_COLOR.body,
        lineHeight: 1.25,
      },
      th: {
        fontSize: REPORT_TYPE.note,
        bold: true,
        color: REPORT_COLOR.muted,
        margin: [6, 0, 0, 0],
      },
      td: {
        fontSize: REPORT_TYPE.note + 0.5,
        color: REPORT_COLOR.body,
        margin: [6, 0, 0, 0],
      },
    },
    // Page numbers only, and only past page one — the document's own
    // furniture rather than the browser's.
    footer: (currentPage: number, pageCount: number) =>
      pageCount > 1
        ? {
            text: `${currentPage} / ${pageCount}`,
            alignment: "center",
            fontSize: REPORT_TYPE.note,
            color: REPORT_COLOR.muted,
            margin: [0, 20, 0, 0],
          }
        : undefined,
    content,
  };
  return definition;
}

