/**
 * Every colour and face a chart is drawn with, in one place.
 *
 * Charts render to standalone SVG strings (see `lib/chart.ts`) so the
 * same markup can be mounted on screen, saved as SVG/PNG and embedded in
 * the PDF and Word exports. A standalone file cannot read Tailwind tokens
 * or CSS variables, so the values live here as plain hex. Components
 * never hard-code a chart colour; they read this module.
 *
 * Colours follow Team D's "Canadian paper" language
 * (docs/design/visual-language.md on ui-paper-redesign): St. Lawrence
 * blue, maple red and prairie gold are theirs, as are the inks and
 * rules. Their slots 4-6 (glacier teal, fireweed, boreal green) fail the
 * dataviz validator's chroma floor and colour-vision separation as an
 * adjacent run, so slots 3, 5 and 6 here are a teal, violet and green
 * that pass. The full order passes every check on card stock (#FFFCF5),
 * page stock (#F6F1E6) and white. Re-run the validator after any swap:
 *   node scripts/validate_palette.js "<hex,...>" --mode light --surface "<surface>"
 */

export const CHART_THEME = {
  /** Categorical series, in fixed order. Never cycled: a 7th series is
   * not drawn (the editor caps series at six). */
  series: ["#1F5F99", "#C1271B", "#008C7A", "#B7791F", "#7B5AA6", "#4F8A2B"],
  /** Card stock: the background of a downloaded chart, and the colour of
   * the gaps between stacked segments. On screen the chart has no
   * background of its own and sits on the sheet. */
  surface: "#FFFCF5",
  /** "Highlight one category": that bar in maple red, every other bar in
   * ink, so the eye lands on one comparison. */
  highlight: "#C1271B",
  rest: "#34302A",
  ink: "#1B1A17",
  body: "#34302A",
  muted: "#675F53",
  /** Gridlines and axis rules: hairlines one shade off the stock. */
  grid: "#E6DCC8",
  axis: "#C9BEA8",
  /** The app's one typeface. On screen the chart inherits the page's
   * `--font-sans` (next/font's Plex); standalone, it names Plex and falls
   * back to the system sans. Exports embed the TTF (lib/export-fonts.ts).
   * Numbers use tabular figures. */
  font: "var(--font-sans, 'IBM Plex Sans'), 'IBM Plex Sans', system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif",
} as const;

/**
 * Colour presets the chart editor offers. Each is a fixed order, never
 * cycled, built from the tokens above:
 *
 * - **standard**: the categorical order above (blue first).
 * - **neutral**: inks only, for a document that must not shout. Steps
 *   in lightness, so series stay apart in greyscale print.
 * - **red**: maple red on the first series, ink on the rest, so the eye
 *   goes to one thing.
 * - **cb** (colour-blind safe): Okabe–Ito, the palette built to stay
 *   apart under every common colour-vision deficiency.
 */
export type PaletteName = "standard" | "neutral" | "red" | "cb";

export const PALETTES: Record<PaletteName, { label: string; colors: readonly string[] }> = {
  standard: { label: "Standard", colors: CHART_THEME.series },
  neutral: { label: "Neutral", colors: [CHART_THEME.body, CHART_THEME.muted, "#9A8F7E", "#B9AE98", "#53493D", "#7E7464"] },
  red: { label: "Canadian red accent", colors: [CHART_THEME.highlight, CHART_THEME.body, CHART_THEME.muted, "#9A8F7E", "#B9AE98", "#53493D"] },
  cb: { label: "Colour-blind safe", colors: ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7", "#56B4E9"] },
};

export function seriesColor(index: number, palette: PaletteName = "standard"): string {
  const colors = (PALETTES[palette] ?? PALETTES.standard).colors;
  return colors[index % colors.length];
}
