# Visual language: Canadian paper

The web app's look, and the token contract every surface styles against.
Tokens live in [`web/tailwind.config.ts`](../../web/tailwind.config.ts);
the CSS helpers in [`web/styles/globals.css`](../../web/styles/globals.css).
This doc says what each one is *for*.

## The idea

MapleQuery answers questions from government records, so it should look
like a well-kept government record: the Canada Gazette, a Hansard page, a
ledger, a filed form. Warm paper stock, ink-black type, hairline rules,
footnoted figures, a red rule or a stamp where one thing needs to be
seen. It should feel printed and careful, not cute: no flags waving, no
moose.

Structure and density come from data-product dashboards (Gauge was the
reference): square corners, 1px framed boxes, small uppercase mono labels,
numbered sections ("01", "02"), large light headlines, generous
whitespace around dense tables, and line-weight charts.

Rules of thumb:

1. **Paper, not screen.** Nothing is pure white or pure black. Pages sit
   on `canvas`; raised things are card stock (`bg-white`, which is
   re-pointed to `#FFFCF5`) with a hairline border.
2. **Square corners.** The radius scale is pulled in to 0–4px app-wide;
   only `rounded-full` stays round (dots, avatars).
3. **Rules do the work of boxes.** Prefer a hairline (`border-hairline`)
   or an ink rule (`border-ink`) to a shadow. Shadows are flat and warm, a
   sheet lifted off a desk.
4. **Red is rare.** Canadian red marks *the one thing*: the primary
   action, a section's short rule, a citation marker, a stamp. A screen
   with red on everything has no red on anything.
5. **Two families, no more.** IBM Plex Sans for everything people read;
   IBM Plex Mono only for buttons and small uppercase UI labels.

## Type

The rule: **IBM Plex Sans for everything you read, IBM Plex Mono for
everything you press or scan as a label.** There is no serif.

| Family | Token | Use |
| -- | -- | -- |
| IBM Plex Sans 300–600, italic | `font-sans` (default), `font-display`, `font-serif` | Headlines, body, chat answers, tables, figures. `font-serif` / `font-display` are kept names that now point at Plex Sans. |
| IBM Plex Mono 400–500 | `font-mono` | Nav items, button text, uppercase eyebrows and section labels (`.label-caps`), folios, badges and chips, code and IDs. |

Do not set running text or numbers in table cells in mono. Figures get
their alignment from `tabular-nums` (global on tables), not from a
monospace face.

Hierarchy comes from weight, size, tracking and case:

- headlines: Plex Sans Light (300), large and tight. Hero 56–66px /
  1.04 at `-0.03em`; page titles 36–48px; section heads 24–40px at
  `-0.01em`;
- body and answers: Plex Sans 400 at 15–16px, 1.7 leading for answers;
- labels: Plex Mono 500, 11px uppercase at `0.12em`.

Both load through `next/font` with `latin` + `latin-ext`, so accented
names (Québec, Île-du-Prince-Édouard, Nunavummiut place names) set in the
same face rather than a fallback.

## Colour tokens

Contract names (kept from the previous theme; values changed). Text
contrast is on `canvas` (#F6F1E6).

| Token | Value | Use | Contrast |
| -- | -- | -- | -- |
| `canvas` | `#F6F1E6` | Page stock. | — |
| `surface-soft` | `#EDE5D4` | Deeper stock: wells, chips, table heads, hover. | — |
| `surface-card` | `#E3D9C4` | Deepest stock: pressed / selected fills. | — |
| `white` | `#FFFCF5` | Card stock (every `bg-white`). | — |
| `ink` | `#1B1A17` | Headings, figures, primary text, ink rules, dark buttons. | 15.5:1 |
| `body` | `#34302A` | Running text. | 11.6:1 |
| `muted` | `#675F53` | Captions, labels, secondary text. | 5.6:1 |
| `hairline` | `#DCD3C1` | 1px rules between things. | (decorative) |
| `coral` | `#C1271B` | **Canadian red.** Primary action fill, accent rules, citation markers. Text on it: `text-white`. | 5.2:1 as text; white on it 5.7:1 |
| `coral-active` | `#A21F15` | Hover/pressed red. | 6.8:1 |
| `navy` | `#1F4470` | Ink-blue: links, focus rings, emphasised data. | 8.8:1 |
| `polar` | `#D8CFBC` | Neutral fill for inactive marks/tracks. | — |
| `teal` | `#2C6A66` | Spruce: secondary accent. | 5.6:1 |
| `amber` | `#B7791F` | Prairie gold fills (warnings, highlights). For text use `gold-text`. | 3.2:1 (fills only) |
| `success` | `#2E6B47` | Published / OK. | 5.6:1 |
| `error` | `#B42318` | Errors. | 5.8:1 |

> `bg-coral` used to be a pale coral paired with `text-ink`. That pairing
> now fails contrast, so `globals.css` forces light text on
> `.bg-coral.text-ink` as a guard. New markup should say `text-white`.

New tokens:

| Token | Value | Use |
| -- | -- | -- |
| `paper`, `paper-deep`, `paper-card`, `paper-edge` | `#F6F1E6`, `#EDE5D4`, `#FFFCF5`, `#E6DCC8` | Explicit stock names for new code. |
| `rule` | `#C9BEA8` | A stronger rule: section breaks, table header underline. |
| `rule-strong` | `#1B1A17` | Ink rule for framed boxes. |
| `red`, `red-flag`, `red-deep`, `red-tint` | `#C1271B`, `#D52B1E`, `#A21F15`, `#F6E2DC` | Same red as `coral` under its real name; `red-flag` only for large marks; `red-tint` for a highlighted row/footnote. |
| `gold`, `gold-text` | `#B7791F`, `#8F5D12` | Gold fill; gold that passes as text (5.0:1). |
| `chart-1` … `chart-8` | see below | Categorical series. Also CSS vars `--chart-1` … `--chart-8`. |

Radius scale: `sm` 1px, default/`md` 2px, `lg`/`xl` 3px, `2xl` 4px,
`3xl` 6px, `full` round. Shadow scale is warm and low (`shadow-sm` is a
1px under-rule; `shadow-lg` is a lifted sheet).

## Chart palette

For charts on paper or card stock. Use in this order; a chart reads the
series in its legend order, so the first series always gets `chart-1`.

| # | Name | Hex | Contrast on canvas |
| -- | -- | -- | -- |
| 1 | St. Lawrence blue | `#1F5F99` | 5.9:1 |
| 2 | Maple red | `#C1271B` | 5.2:1 |
| 3 | Prairie gold | `#B7791F` | 3.2:1 |
| 4 | Glacier teal | `#2A8C9E` | 3.5:1 |
| 5 | Fireweed | `#B0558A` | 4.1:1 |
| 6 | Boreal green | `#2F7D5B` | 4.4:1 |
| 7 | Birch bark | `#8A5A3B` | 5.2:1 |
| 8 | Shield granite | `#5E6670` | 5.2:1 |

Every colour clears 3:1 against `canvas` and card stock (WCAG non-text
contrast). The first six were checked under simulated deuteranopia,
protanopia and tritanopia (Machado 2009, full severity): the closest pair
stays at CIELAB ΔE ≥ 9.8, so they remain separable. Seven and eight are
there for completeness; past six series, group the tail as "Other" in
`chart-8` rather than introducing a seventh hue. A single-series chart uses
`chart-1`; red is reserved for "the one to look at" (a highlighted bar,
the selected series), which is why it is second rather than first.

Chart furniture: gridlines `hairline`, axes and tick labels `muted` in
Plex Sans 11px with tabular figures, the zero line `ink` at 1px, titles
Plex Sans. No rounded bar ends
needed; square ends match the rest of the system.

## Texture and marks

All in `globals.css`:

- `body` background — the page texture, attached to the viewport
  (`background-attachment: fixed`, so it never shimmers on scroll): `--fibre`, a slow mottle stretched
  sideways like pulp fibre, drawn once at viewport size so it has no tile seams, over `--grain`, a fine tooth
  (160px tile), plus a faint grey edge vignette. Both noise layers are
  neutral grey, so the warm stock colour does the warming and the
  texture adds no tan cast.
- `.paper-card` — card stock, smooth (no texture), so content on it reads
  more cleanly than the page.
- `.ledger` — ruled foolscap lines; `.dot-field` — a sepia dot grid.
- `.label-caps` — 11px mono uppercase label. `.folio` — red section
  number ("01").
- `.rule-red` — a 28px red bar above a section head. `.rule-double` — a
  Gazette masthead double rule.
- `.stamp` — a slightly rotated, double-ruled red stamp. At most one per
  screen.
- `.footnote-ref` — superscript mono citation marker.

The leaf is the eleven-point flag geometry as inline SVG
(`components/ui/logo.tsx`: `Leaf`, `LogoMark`, `Wordmark`). The footer
says the project is independent of government, because a red leaf on a
paper page could otherwise read as official.

## Accessibility and performance

- Text tokens meet WCAG AA (4.5:1) on `canvas`, `surface-soft` and card
  stock, except `amber`, which is for fills; use `gold-text` for gold
  words.
- Focus is always a visible `navy` ring.
- `prefers-reduced-motion` disables animation globally.
- Content never starts hidden. No fade-in-on-scroll and no demo that
  fills in over time: every panel renders complete on first paint.
- Texture is two small inline SVG tiles on one fixed layer: no image
  request, no layout shift, no repaint on scroll. Measured on the
  textured page, `muted` text stays at 4.7:1 or better and `body` at
  9.8:1.
