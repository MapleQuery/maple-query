/**
 * IBM Plex Sans for exports: the app's one typeface, in documents too.
 *
 * The screen gets Plex from `next/font` (Team D's layout). Exports cannot
 * use that: an SVG drawn through a canvas cannot see the page's fonts,
 * pdfmake needs the TTF bytes, and Word renders with what the reader has
 * installed unless the file embeds it. So the TTFs are served from
 * `public/fonts/` (SIL Open Font License, `IBM-Plex-OFL.txt` beside them)
 * and fetched only when someone exports, about 200 KB a face.
 *
 * Every loader degrades: a face that will not load is left out, and the
 * caller falls back (system sans in a chart image, Roboto in the PDF,
 * Word's substitute for "IBM Plex Sans" in the DOCX). An export never
 * fails over a font.
 */

export const EXPORT_FONT = "IBM Plex Sans";

export type Face = "Regular" | "SemiBold" | "Bold" | "Italic" | "BoldItalic";

const cache = new Map<Face, Promise<Uint8Array | null>>();

export function loadFace(face: Face): Promise<Uint8Array | null> {
  let p = cache.get(face);
  if (!p) {
    p = fetch(`/fonts/IBMPlexSans-${face}.ttf`)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((b) => (b ? new Uint8Array(b) : null))
      .catch(() => null);
    cache.set(face, p);
  }
  return p;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/**
 * The chart SVG with Plex embedded as `@font-face`, for drawing through
 * a canvas. Regular for labels, SemiBold for the framed title.
 */
export async function withEmbeddedFonts(svg: string): Promise<string> {
  const faces: [Face, number][] = [
    ["Regular", 400],
    ["SemiBold", 600],
  ];
  const loaded = await Promise.all(faces.map(([f]) => loadFace(f)));
  const rules = faces
    .map(([, weight], i) => {
      const bytes = loaded[i];
      if (!bytes) return "";
      return `@font-face{font-family:'${EXPORT_FONT}';font-weight:${weight};src:url(data:font/ttf;base64,${toBase64(bytes)}) format('truetype');}`;
    })
    .join("");
  if (!rules) return svg;
  return svg.replace(/^(<svg[^>]*>)/, `$1<defs><style>${rules}</style></defs>`);
}
