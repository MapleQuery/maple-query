/**
 * The notebook as a Word document.
 *
 * Journalists work in Word, and a PDF is where editing stops. This is the
 * one export that produces something someone can keep writing in.
 *
 * It consumes `lib/report.ts`'s model, the same one the PDF writer takes,
 * so the two outputs stay recognisably the same piece. What is specific
 * here is Word's own vocabulary: real named styles rather than direct
 * formatting, so a heading is navigable, restyleable, and picked up by a
 * table of contents. Word's stock Title and Heading styles are serif and
 * blue; left alone they make every export look like a school essay, so
 * the ones this document uses are declared outright.
 *
 * `docx` is imported dynamically — a few hundred kilobytes of OOXML
 * writer that only matters once someone picks this format.
 */

import type { Paragraph as ParagraphT, Table as TableT } from "docx";
import { EXPORT_FONT, loadFace } from "@/lib/export-fonts";
import {
  REPORT_COLOR,
  REPORT_TYPE,
  bareHex,
  numericColumn,
  rasterizeSvg,
  type Report,
  type ReportRun,
} from "@/lib/report";

/** Word sizes are half-points. */
const hp = (points: number): number => Math.round(points * 2);

export async function exportNotebookAsDocx(report: Report): Promise<Blob> {
  const {
    AlignmentType,
    LevelFormat,
    BorderStyle,
    Document,
    ExternalHyperlink,
    HeadingLevel,
    ImageRun,
    Packer,
    Paragraph,
    ShadingType,
    Table,
    TableCell,
    TableRow,
    TextRun,
    WidthType,
  } = await import("docx");

  // Rasterise first: the document tree is built synchronously below.
  const charts = new Map<
    number,
    { bytes: Uint8Array; width: number; height: number }
  >();
  await Promise.all(
    report.nodes.map(async (node, i) => {
      if (node.kind !== "chart") return;
      const raster = await rasterizeSvg(node.svg, node.width, node.height);
      if (raster) {
        // Scaled to the text column so a wide chart does not run into
        // the margin.
        const width = Math.min(node.width, 600);
        charts.set(i, {
          bytes: raster.bytes,
          width,
          height: Math.round((node.height / node.width) * width),
        });
      }
    }),
  );

  const runs = (
    source: ReportRun[],
  ): (InstanceType<typeof TextRun> | InstanceType<typeof ExternalHyperlink>)[] =>
    source.map((r) => {
      const run = new TextRun({
        text: r.text,
        ...(r.bold ? { bold: true } : {}),
        ...(r.italic ? { italics: true } : {}),
        ...(r.color ? { color: bareHex(r.color) } : {}),
        ...(r.mono ? { font: EXPORT_FONT } : {}),
        ...(r.scale ? { size: hp(REPORT_TYPE.body * r.scale) } : {}),
        ...(r.link ? { color: bareHex(REPORT_COLOR.link), underline: {} } : {}),
      });
      return r.link ? new ExternalHyperlink({ link: r.link, children: [run] }) : run;
    });

  const children: (ParagraphT | TableT)[] = [];
  const push = (n: ParagraphT | TableT) => children.push(n);

  push(
    new Paragraph({
      text: report.title,
      heading: HeadingLevel.TITLE,
      keepNext: true,
    }),
  );
  push(new Paragraph({ style: "Prepared", children: [new TextRun(report.prepared)] }));

  // Each ordered list is its own numbering instance, so every list
  // starts at its own first number instead of carrying on from the last.
  let listInstance = 0;

  report.nodes.forEach((node, i) => {
    switch (node.kind) {
      case "title":
        push(new Paragraph({ text: node.text, heading: HeadingLevel.TITLE }));
        break;
      case "heading":
        push(
          new Paragraph({
            heading:
              node.level === 1
                ? HeadingLevel.HEADING_1
                : node.level === 2
                  ? HeadingLevel.HEADING_2
                  : HeadingLevel.HEADING_3,
            children: runs(node.runs),
          }),
        );
        break;
      case "paragraph":
        push(new Paragraph({ children: runs(node.runs) }));
        break;
      case "list": {
        const instance = ++listInstance;
        node.items.forEach((item) =>
          push(
            node.ordered
              ? new Paragraph({
                  children: runs(item),
                  numbering: { reference: node.start === 1 ? "ordered" : `ordered-${node.start}`, level: 0, instance },
                })
              : new Paragraph({ children: runs(item), bullet: { level: 0 } }),
          ),
        );
        break;
      }
      case "note":
        push(new Paragraph({ style: "Note", children: [new TextRun(node.text)] }));
        break;
      case "code":
        node.lines.forEach((line, idx) =>
          push(
            new Paragraph({
              style: "Code",
              // Shading on every line so the block reads as one panel.
              shading: {
                type: ShadingType.CLEAR,
                fill: bareHex(REPORT_COLOR.soft),
              },
              spacing: {
                before: idx === 0 ? 80 : 0,
                after: idx === node.lines.length - 1 ? 160 : 0,
              },
              children: [new TextRun(line || " ")],
            }),
          ),
        );
        break;
      case "table": {
        const numeric = node.columns.map((_, ci) => numericColumn(node.rows, ci));
        const border = {
          style: BorderStyle.SINGLE,
          size: 4,
          color: bareHex(REPORT_COLOR.hairline),
        };
        push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: {
              top: border,
              bottom: border,
              left: { style: BorderStyle.NONE, size: 0, color: "auto" },
              right: { style: BorderStyle.NONE, size: 0, color: "auto" },
              insideHorizontal: border,
              insideVertical: {
                style: BorderStyle.NONE,
                size: 0,
                color: "auto",
              },
            },
            rows: [
              new TableRow({
                tableHeader: true,
                children: node.columns.map(
                  (c, ci) =>
                    new TableCell({
                      shading: {
                        type: ShadingType.CLEAR,
                        fill: bareHex(REPORT_COLOR.soft),
                      },
                      children: [
                        new Paragraph({
                          style: "TableText",
                          ...(numeric[ci] ? { alignment: AlignmentType.RIGHT } : {}),
                          children: [
                            new TextRun({
                              text: c,
                              bold: true,
                              color: bareHex(REPORT_COLOR.muted),
                            }),
                          ],
                        }),
                      ],
                    }),
                ),
              }),
              ...node.rows.map(
                (row) =>
                  new TableRow({
                    children: row.map(
                      (cell, ci) =>
                        new TableCell({
                          children: [
                            new Paragraph({
                              style: "TableText",
                              // Figures line up on their last digit.
                              ...(numeric[ci] ? { alignment: AlignmentType.RIGHT } : {}),
                              children: [new TextRun(cell)],
                            }),
                          ],
                        }),
                    ),
                  }),
              ),
            ],
          }),
        );
        if (node.note) {
          push(
            new Paragraph({
              style: "Note",
              children: [new TextRun(node.note)],
            }),
          );
        }
        break;
      }
      case "chart": {
        const chart = charts.get(i);
        if (!chart) break;
        // Title, image and caption kept on one page with keepNext.
        push(
          new Paragraph({
            keepNext: true,
            spacing: { before: 200, after: node.subtitle ? 20 : 80 },
            children: [new TextRun({ text: node.title, bold: true, size: hp(REPORT_TYPE.h3 + 1), color: bareHex(REPORT_COLOR.ink) })],
          }),
        );
        if (node.subtitle) {
          push(
            new Paragraph({
              keepNext: true,
              spacing: { after: 80 },
              children: [new TextRun({ text: node.subtitle, size: hp(REPORT_TYPE.note + 0.5), color: bareHex(REPORT_COLOR.muted) })],
            }),
          );
        }
        push(
          new Paragraph({
            keepNext: true,
            spacing: { before: 40, after: 60 },
            children: [
              new ImageRun({
                type: "png",
                data: chart.bytes,
                transformation: { width: chart.width, height: chart.height },
                altText: { name: node.title, title: node.title, description: node.caption.join(" ") },
              }),
            ],
          }),
        );
        node.caption.forEach((line, idx) =>
          push(
            new Paragraph({
              style: "Note",
              keepNext: idx < node.caption.length - 1,
              spacing: { after: idx === node.caption.length - 1 ? 200 : 0 },
              children: [new TextRun(line)],
            }),
          ),
        );
        break;
      }
    }
  });

  // Plex Sans is named on every style and embedded, so the document
  // reads the same on a machine without it. Word honours embedded
  // TrueType; if embedding throws, the file is built without it and
  // Word substitutes for the named font.
  const regular = await loadFace("Regular");
  const embedded = regular ? [{ name: EXPORT_FONT, data: regular as unknown as Buffer }] : [];
  const build = (fonts: typeof embedded) => new Document({
    ...(fonts.length > 0 ? { fonts } : {}),
    creator: "MapleQuery",
    title: report.title,
    styles: {
      default: {
        document: {
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.body),
            color: bareHex(REPORT_COLOR.body),
          },
          paragraph: { spacing: { line: 300, after: 140 } },
        },
        // Word's stock heading styles are blue Calibri Light and its
        // Title is a serif with a rule under it. Overridden so an export
        // looks like this product rather than like Word's defaults.
        title: {
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.title),
            bold: true,
            color: bareHex(REPORT_COLOR.ink),
          },
          paragraph: { spacing: { after: 60 } },
        },
        heading1: {
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.h1),
            bold: true,
            color: bareHex(REPORT_COLOR.ink),
          },
          // keepNext: a heading never ends a page without its text.
          paragraph: { spacing: { before: 280, after: 120 }, keepNext: true, keepLines: true },
        },
        heading2: {
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.h2),
            bold: true,
            color: bareHex(REPORT_COLOR.ink),
          },
          paragraph: { spacing: { before: 240, after: 100 }, keepNext: true, keepLines: true },
        },
        heading3: {
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.h3),
            bold: true,
            color: bareHex(REPORT_COLOR.ink),
          },
          paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, keepLines: true },
        },
      },
      paragraphStyles: [
        {
          id: "Prepared",
          name: "Prepared",
          basedOn: "Normal",
          run: { size: hp(REPORT_TYPE.note), color: bareHex(REPORT_COLOR.muted) },
          paragraph: { spacing: { after: 260 } },
        },
        {
          id: "Note",
          name: "Note",
          basedOn: "Normal",
          run: {
            size: hp(REPORT_TYPE.note),
            italics: true,
            color: bareHex(REPORT_COLOR.muted),
          },
          paragraph: { spacing: { after: 180 } },
        },
        {
          id: "Code",
          name: "Code",
          basedOn: "Normal",
          run: {
            font: EXPORT_FONT,
            size: hp(REPORT_TYPE.code),
            color: bareHex(REPORT_COLOR.body),
          },
          paragraph: { spacing: { line: 240, after: 0 } },
        },
        {
          id: "TableText",
          name: "Table Text",
          basedOn: "Normal",
          run: { size: hp(REPORT_TYPE.note + 0.5) },
          paragraph: { spacing: { before: 40, after: 40, line: 240 } },
        },
      ],
    },
    // Ordered lists in decimal, "1." — without a numbering definition
    // Word draws every numbered item as a bullet.
    numbering: {
      config: [...new Set(report.nodes.flatMap((n) => (n.kind === "list" && n.ordered ? [n.start] : [])).concat(1))].map((start) => ({
        reference: start === 1 ? "ordered" : `ordered-${start}`,
        levels: [
          {
            level: 0,
            format: LevelFormat.DECIMAL,
            text: "%1.",
            start,
            alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 540, hanging: 360 } } },
          },
        ],
      })),
    },
    sections: [
      {
        properties: {
          page: { margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } },
        },
        children,
      },
    ],
  });
  try {
    return await Packer.toBlob(build(embedded));
  } catch {
    return Packer.toBlob(build([]));
  }
}
