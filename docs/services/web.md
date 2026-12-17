# web

Next.js 15 App Router frontend for MapleQuery. Deployed to Vercel, hits the
agent-service Cloud Run backend over SSE + REST. Stateless client; all
conversation, notebook, and explorer state lives in the browser's
`localStorage`.

Repo location: `/web` (repo root, not under `services/`; this isn't a
Python service and doesn't fit the services layout).

---

## Layout

```
web/
├── app/                 # App Router entrypoints
│   ├── layout.tsx       # Root layout + font wiring + header + footer
│   ├── not-found.tsx    # Paper 404; error.tsx is the route error boundary
│   ├── page.tsx         # Landing
│   ├── chat/            # /chat and /chat/[conversationId]
│   ├── notebook/        # /notebook and /notebook/[notebookId]
│   ├── explorer/        # /explorer (single session in localStorage)
│   └── datasets/        # /datasets list + /datasets/[packageId] detail
├── components/
│   ├── ui/              # shadcn-style primitives (Button, Input, Toast, …),
│   │                    # logo.tsx (Leaf / LogoMark / Wordmark) and page.tsx
│   │                    # (PageHeader, SectionHeading, StatTile, ErrorNotice,
│   │                    # EmptyState) shared by the browse pages
│   ├── layout/          # Site header (masthead) + footer
│   ├── evidence/        # Shared across all three surfaces:
│   │                    # Message, EvidenceRail, DatasetCard, DatasetChip,
│   │                    # ColumnList, SqlBlock, RowsTable, ResultChart,
│   │                    # CostBadge
│   ├── chat/            # ChatContainer + composer + conversation switcher
│   ├── notebook/        # NotebookContainer + ChartBlock + ScopePicker
│   │                    # + ProseToolbar + MD/PDF/DOCX writers
│   └── explorer/        # ExplorerContainer + step chain
├── lib/
│   ├── api.ts           # REST wrappers (datasets, columns, /sql/run)
│   ├── sse.ts           # POST-capable SSE via @microsoft/fetch-event-source,
│   │                    # dispatches typed AgentEvent unions after zod-validating
│   ├── types.ts         # zod schemas mirroring the agent event dataclasses
│   ├── chart.ts         # rows → SVG string (grouping, inference, render), no deps
│   ├── fields.ts        # column kinds, plain labels, amendment dedupe, money format
│   ├── columns.ts       # recognises loader-generated `__col_N` names
│   ├── notebook.ts      # block-shape helpers: export filter, chart source,
│   │                    # quick-scope candidates, inline-chart migration
│   ├── prose.ts         # what a text block may contain + how it renders
│   ├── report.ts        # notebook → neutral document model (PDF + Word)
│   ├── result-rows.ts   # folds sql_executed's preview + the rows frames
│   ├── storage.ts       # localStorage with per-collection LRU index (max 50)
│   │                    # + quota-exceeded eviction
│   ├── dataset-titles.ts # package_id → title cache + backfill hook
│   ├── history.ts       # append helpers + 200-message wall
│   ├── highlight.ts     # shiki singleton for SQL highlighting
│   ├── config.ts        # NEXT_PUBLIC_* env reading + bearer header builder
│   └── utils.ts         # cn, uuid, formatters
└── styles/globals.css   # Tailwind base, paper grain, type helpers
                         # (.label-caps, .folio, .stamp, …), prose + shiki
```

---

## Design system

"Canadian paper": warm paper stock, ink type, hairline rules, footnoted
figures, Canadian red used sparingly. The full language (what each token
is for, type scale, chart palette, texture helpers, contrast figures) is
in [Visual language](../design/visual-language.md); this section is the
short version.

Tokens live in `tailwind.config.ts`. The original names (`canvas`,
`surface-soft`, `surface-card`, `ink`, `body`, `muted`, `hairline`,
`coral`, `coral-active`, `navy`, `polar`, `teal`, `amber`, `success`,
`error`) are a contract: values changed, names kept, so surfaces styled
against them pick up the theme. `coral` is now Canadian red and takes
`text-white`; a guard in `globals.css` lightens text on any
`.bg-coral.text-ink` left over from the old pale coral. New tokens:
`paper-*`, `rule`, `red-*`, `gold-*`, and `chart-1`…`chart-8` (the
categorical chart palette, also exposed as CSS variables). `white` is
re-pointed at card stock (`#FFFCF5`), the radius scale is pulled in to
0–4px (`rounded-full` stays round), and shadows are flat and warm.

Two families via `next/font/google`: **IBM Plex Sans** for everything
read (headlines in Light, body, chat answers, tables and figures with
`tabular-nums`) and **IBM Plex Mono** only for buttons, nav and small
uppercase labels. `font-serif` and `font-display` are kept as names and
point at Plex Sans. Both load `latin-ext` so accented names set in the
same face. The page texture is a fixed `body::before` layer of two
neutral-grey SVG noise tiles (fine grain plus fibre mottle).

Browse pages (`/politicians`, `/datasets`, their detail pages) open with
`PageHeader` and use `SectionHeading` / `StatTile` from
`components/ui/page.tsx`, so they read as one publication. The footer is
hidden on the full-height workbench surfaces (`/chat`, `/notebook`,
`/explorer`), which size themselves to `100vh - 4rem`; the masthead keeps
that height (3px red rule + 61px bar + 1px rule).

`prefers-reduced-motion` is respected globally in `styles/globals.css`.

---

## Surfaces

### /chat · primary
- Two columns on `lg+`: message thread (left), evidence rail (right).
- Conversation switcher sidebar (LRU up to 50, backed by
  `mq:conversations:v1:*` in localStorage).
- SSE events dispatch through `useChatStream` (reducer keyed on event name).
  While a turn runs, each `tool_started {tool, label}` event shows as a
  progress line beside the loader ("Searching government websites: …").
- History is client-supplied per turn; the server owns compaction (5.1 §6).
- `/chat` (no id) redirects client-side to the most recent conversation or
  spawns a new one.

### Chat → notebook (`lib/turn-to-block.ts`, `components/chat/turn-actions.tsx`)

A finished chat answer moves into a notebook as a *completed* query
block (text, SQL, rows, live sources) plus a chart block when its rows
have a shape. Nothing re-runs, so the notebook shows the numbers the
user just read, at no second cost.

- **Add to notebook** under every answer. A conversation links to one
  notebook (`StoredConversation.notebookId`); later answers append
  there. The dropdown starts a new notebook or picks a recent one.
- **Open as notebook** in the chat header turns the whole conversation
  into one; an empty notebook offers recent conversations to import.
- Notebooks keep `source` (the conversation they came from) and link
  back to it.
- Blocks cite what the answer cites (`/datasets/<id>` links in its
  text), not every ranked candidate. StatCan rows are pivoted to one
  column per series (`pivotSourceRows`) so they chart as lines.
- **Show evidence** reopens any earlier answer's trace in the rail.

### /notebook · secondary
- Ordered list of **prose** (Markdown), **query** (single-turn `/chat`) and
  **chart** blocks. All three move, delete, and hide the same way.
- Any block can be marked **hidden**: still in the editor, still editable
  and runnable, left out of the export. A notebook is both the workspace a
  question was worked out in and the document that comes out, and this is
  the seam — research that led somewhere should not have to be deleted to
  keep it out of the finished piece. Hidden blocks are dimmed and tagged
  rather than collapsed, and the header counts them (`5 blocks · 2 not
  exported`) so nothing goes missing quietly. Export is disabled when every
  block is hidden.
- A single **Export** control with a format menu. **PDF** and **Word**
  are generated documents — no print dialog, no browser furniture — built
  from a shared model; see "Exported documents". **Markdown** (`.md`)
  stays a plain-text rendering of the same blocks.
- No export carries an "exported at" line. A timestamp is metadata about
  the act of exporting, not part of the piece, and it dates a document
  that is about to be edited anyway.
- Prose blocks have a formatting toolbar: headings, bold and italics as
  ordinary Markdown, plus font size and colour. See "Prose formatting".
- An insert point below a query block that has run offers that block's
  datasets under **Ask about**, inserting a query block already scoped to
  the one picked. The relevant datasets at any point in a notebook are
  the ones the reader just saw, so the offer comes from the nearest
  finished query *above* rather than from everything the document has
  ever touched (`quickScopeCandidates`).
- Dataset references (the `Scoped to:` and `Datasets:` rows, and the
  `Sources:` line in an export) are named by title, not package UUID. See
  "Dataset titles" below.
- Every query block carries a **scope** — the datasets it is pinned to,
  re-sent as `scope_package_ids` on each run. It comes from the block's own dataset picker
  (`scope-picker.tsx`, backed by `GET /datasets`); "drop scope" clears it.
  The client can also take a scope from an accepted suggestion, but the
  server no longer emits suggestions, and the best-effort pipeline accepts
  `scope_package_ids` without using it (scoped turns were deleted with
  the warehouse-first design). Scope lives on the
  block rather than chaining from a previous block, because blocks are
  reorderable and deletable and a parent→child link breaks silently the
  moment one is moved.
- Re-running a query block clears its result and re-streams. Any chart
  reading it redraws, because a chart block holds a reference rather than a
  copy (see "Charts").

### /explorer · secondary
- Left column: prompt input + step chain (prompt cards + SQL cards).
- Right column: active step's SQL editor + rows table.
- Step 1 always comes from `/chat` (single-turn); subsequent SQL edits go
  through `/sql/run` directly.
- One active session per browser (localStorage key `explorer:current-v1`).

### / and /datasets · landing / corpus browser
- Static-ish surfaces in the [visual language](../design/visual-language.md)
  (originally laid out from `docs/UIUX/maplequery-concepts/`). `/datasets`
  is a numbered catalogue list rather than a card grid, so titles and
  summaries scan in one column.
- The landing page is static: its stat band figures come from the docs
  (comments in `components/marketing/corpus-stats.tsx` name each source),
  and the hero, evidence and notebook demos all render one real answer
  frozen in `lib/demo-answer.ts`. Nothing on it waits for scroll or
  animation to fill in. It describes the answering pipeline in
  [ARCHITECTURE](../../ARCHITECTURE.md#how-a-question-is-answered);
  update the copy when that changes. `/explorer` is not featured: its
  prompt step needs the warehouse SQL tools, which are off by default.
- `/datasets` hits `GET /datasets?q=` for semantic search.
- `/datasets/[packageId]` also hits `GET /datasets/{id}/documents` for the
  "Source files" table — per-file open.canada.ca download links, with an
  "Enriched" badge on the representative document. The section hides
  itself when the fetch fails or returns no files.
- Columns named `__col_<n>` are the ones whose names the loader had to
  invent, and the columns table marks them `unnamed` and suppresses their
  description. The enrichment wrote a description for each from its values
  alone, which produced several near-identical paragraphs that read as
  information and are not; one banner above the table explains the cause
  once instead. `lib/columns.ts` holds the single definition of "unnamed"
  on the client. Read-time header recovery is a property of a *turn* and
  is never written back to the enriched column table, so this browsing
  surface always shows the generated names.

### /politicians · leader profiles
- `/politicians` lists the Prime Minister and the 13 premiers (`GET /politicians`),
  one card each with a status chip per category (published / not published /
  site blocks access / not machine-readable yet / last good copy).
- `/politicians/[slug]` (`GET /politicians/{slug}`) shows offices held, then one
  section per category: each source with its status and reason, totals per
  record type and office (cumulative rows never summed), and the newest records
  with a link to the government file each came from.
- Data is the curated profile tables, read through the same functions as the
  agent's `politician_profile` tool. Design:
  [politician profiles](../design/politician-profiles.md). Labels and status
  styles live in `lib/politicians.ts`; the relay allows `politicians` and
  `politicians/<slug>` only.

---

## Prose formatting

`lib/prose.ts` owns what a text block may contain and how it renders.

Markdown carries headings, bold and italics natively. It has no spelling
for size or colour, so those ride on one inline element —
`<span style="color:…">`, `<span style="font-size:…em">` — which is
ordinary Markdown-with-inline-HTML rather than a private syntax. That is
what lets one stored string render on screen, through the print pipeline,
and into Word without three dialects of formatting.

Raw HTML in user-authored content passes **two independent filters**.
`rehype-sanitize` runs against an allowlist that admits `span[style]` and
nothing else new, so every default block on scripts, event handlers and
frames stays. Then the `span` renderer re-emits only `color` and
`font-size`, and only when the value matches `#rrggbb` / `<n>em`. A
declaration that clears the allowlist but fails the pattern is dropped
rather than trusted, so neither filter is load-bearing alone.

Colours are a fixed palette of app tokens, not a picker: a report stays
coherent when emphasis comes from a small set, and a closed set is what
makes the Word mapping exact rather than approximate. Sizes are `em`, so
they scale against the print stylesheet's point-based base.

The toolbar is a set of pure string transforms over the Markdown source
(`toggleWrap`, `setHeading`, `applySpanStyle`) — the textarea stays the
editor and Markdown stays what is stored. A WYSIWYG surface would have to
own the document model, and three renderers downstream all read that one
string today. Toolbar controls `preventDefault` on mousedown so clicking
one does not blur the textarea and destroy the selection being operated
on, and the caret is restored explicitly after each edit.

---

## Exported documents

`lib/report.ts` walks the notebook once into a neutral model — headings,
paragraphs of runs, bullets, code, tables, notes, charts — and
`export-pdf.ts` and `export-docx.ts` translate that model into their own
API. One traversal, two writers, so a PDF and a Word file of the same
notebook are recognisably the same piece. `REPORT_TYPE` and
`REPORT_COLOR` give both the same type scale in points.

**Why the PDF is generated rather than printed.** It used to be the
Markdown export rendered into an off-screen iframe with `print()` called
on it. That output carried the browser's own date/URL furniture in the
margins, paginated like a web page, and — because `print()` fired before
the chart data URIs had decoded — showed a broken-image icon where every
chart should have been. None of those are print-stylesheet problems; they
follow from not building the document. pdfmake does the genuinely hard
parts (line breaking, page breaking, keeping a table header with its
rows) and the writer only translates.

Two details that cost real debugging time, both worth not rediscovering:

- Fonts are registered with `pdfMake.addVirtualFileSystem()` and
  `pdfMake.addFonts()`. A `fonts` key on the document definition is
  silently ignored and surfaces only as "font not defined" at layout.
  Both families load from `build/*` bundles that export a `{ vfs, fonts }`
  pair; `build/vfs_fonts` is a bare filename→data map whose shape has
  changed across releases and carries no descriptor. Courier is one of
  PDF's 14 standard faces, so monospaced SQL costs a few kilobytes of
  `.afm` rather than a second TTF family.
- `createPdf(...).getBlob()` returns a promise; it takes no callback. The
  callback form never settles, which reads as a click that did nothing
  rather than as an error.

**Word** uses real named styles rather than direct formatting, so a
heading stays navigable, restyleable and visible to a table of contents.
Word's stock Title and Heading styles are serif and blue; left alone they
make every export look like Word's defaults, so the ones this document
uses are declared outright.

Charts are embedded as PNG in both. `docx` accepts SVG only alongside a
raster fallback and Word's own support is uneven; pdfmake takes data
URIs. `rasterizeSvg` awaits `image.decode()` rather than `onload` —
a decoded image is the actual precondition for drawing one, and getting
that wrong is what produced the broken-image PDF. A chart that will not
rasterise is skipped rather than failing the export.

`docx` and `pdfmake` are both dynamically imported, so only the format
someone picks pays for its writer.

---

## Charts

`lib/chart.ts` turns result rows into an SVG **string**, not a component
tree, and owns the whole feature: no charting dependency is installed.

The string is the point: it is drawable three ways. On screen it is
mounted directly; the Markdown export embeds it as
`![](data:image/svg+xml;base64,…)`; and the PDF and Word writers
rasterise it (see "Exported documents"). A chart built as a mounted React
component would exist on screen and nowhere else, so the report could not
help but disagree with the app.

What to plot is inferred (`inferChartSpec`) from column *kinds*, which
`lib/fields.ts` decides once for the chart and the table alike: `id`
(reference numbers, amendment counters, codes), `time`, `measure`,
`category` and `text`, from each column's name and values, plus a plain
label ("Agreement value", "Department", "Fiscal year (start date)").
A chart **groups and combines**: by default the total of the best money
measure, by the best-filled date bucketed into fiscal years (or else a
department, recipient or other short category). Rows the agent already
summarised have one row per group, so the total is the value as given
and the caption says "Value", not "Total". Raw grant and contract
records are collapsed to the latest amendment per `ref_number` first
(`latestAmendments`): every amendment repeats the agreement's value,
sometimes as a negative adjustment, and summing them all charted a
fiscal year at -$7.1M. Identifiers are never picked. A series (one row
per period) draws as a line; records added up by year draw as bars,
since their years have gaps. The picker reads "Show [Total agreement
value] by [Fiscal year (start date)]", with sum, average and count.

A block stores *overrides* only (`ChartOverrides`, now with
`aggregate`), never a resolved spec, so an untouched block gets the
inference and a re-run against different columns re-infers rather than
pointing at a column that no longer exists.

`RowsTable` uses the same profiles: plain-word headers (the raw name on
hover), dollars formatted, numbers right-aligned, click-to-sort, long
text clipped with the full cell on hover, bilingual names shown in
English, and noise columns (row ids, amendment counters, French twins,
a department code beside its name, empty columns) behind a "Show N more
columns" toggle. In the notebook it adds a totals row under money
columns, counting each agreement once.

**A chart is a block, and it holds a reference.** `sourceBlockId` names
the query block it draws, and the rows are read live on every render. A
snapshot would be reorder- and delete-proof, but it would go stale the
moment its query re-ran — a chart showing the last run's numbers directly
above a table showing this run's is wrong in the way that is hardest to
catch, because nothing on screen looks broken. The cost is that a
reference can dangle, so every one of those states is rendered plainly:
source deleted, source not yet run, and source sitting *below* the chart
(which is a move-one-of-them problem, not a re-run problem). Charts began
as a field on a query block; `migrateInlineCharts` converts that shape on
load, writes the result back without touching `updatedAt`, and is a no-op
by object identity on a notebook that never had one.

A chart of a *hidden* query still exports. Hiding the working-out is the
whole point — the chart is the finding, the query behind it is the
method.

Rows the parse drops, groups past the cap (12 bars of names, 24 of
years), and how many rows were combined into how many groups are all
reported in the chart's own caption rather than silently omitted.

Single series, so no legend — one validated hue (`#005B9F`, which clears
the lightness band, chroma floor and 3:1 contrast on both the white card
and white paper), bars capped at 24px with 4px rounded data-ends, hairline
gridlines only where a line chart needs them, and hover titles on every
mark. The app has no dark mode and the PDF lands on white paper, so there
is one light palette by choice, not by omission.

---

## Dataset titles

`lib/dataset-titles.ts` keeps a `package_id → title` map so no surface has
to print a UUID at the user. It is filled for free from three places that
already carry titles: `datasets_ranked` stream frames, the `/datasets`
list, and the `/datasets/{id}` detail fetch. The map is cached in
localStorage under `mq:dataset-titles:v1` and read through
`useDatasetTitles(ids, known?)`.

An id still unknown after all that — a scope pinned from a suggestion, a
notebook saved before titles were recorded — is backfilled with one
`GET /datasets/{id}`, deduped across components and never retried once
answered. `known` lets a caller pass titles it already holds (a notebook
block stores its own in `packageTitles`), and those ids are never looked
up at all, so reopening a saved notebook costs no requests.

Every failure mode degrades to the raw id, which is what these surfaces
showed before.

---

## Result rows

One `run_sql` execution arrives as two frames: `sql_executed` carries the
first three rows so something can render immediately, then `rows` carries
the whole set. Seeding from the first and appending the second duplicates
the preview — a 100-row `GROUP BY` rendered as "first 20 of 103" with its
three largest groups counted twice.

`lib/result-rows.ts` is the shared fold, used by all three surfaces. The
preview is held until the real set arrives; the first `rows` frame for a
call replaces it and takes ownership, later frames for the same
`sql_call_id` append (`is_last` may be false), and `sql_executed` releases
ownership so a second execution in the same turn starts clean — that
frame carries no call id of its own to key on.

---

## Configuration

The browser never calls agent-service directly. `lib/config.ts` points
every request at `/api/mq/*`, and `app/api/mq/[...path]/route.ts` (edge
runtime) relays the paths the app uses (`chat`, `sql/run`,
`corpus/stats`, `datasets/...`) to Cloud Run, adding the bearer token
server-side and streaming SSE straight through. Anything else is a 404.
The token must never be a `NEXT_PUBLIC_` variable: those are inlined
into the client bundle. `next.config.js` fails the build if any
`NEXT_PUBLIC_` variable's name reads like a secret (TOKEN, SECRET,
PASSWORD, PRIVATE, API_KEY).


Every env var is `NEXT_PUBLIC_*` because it needs to reach the browser. See
`.env.example` for the shape.

| Var                                  | Purpose                                  |
| ------------------------------------ | ---------------------------------------- |
| `MAPLEQUERY_API_BASE_URL`            | Cloud Run agent-service URL, no trailing `/`. Server-only. |
| `MAPLEQUERY_API_TOKEN`               | Bearer token from Secret Manager (see below). Server-only. |
| `NEXT_PUBLIC_MAPLEQUERY_ENV`         | `prod` / `preview` / `dev` label.        |
| `NEXT_PUBLIC_POSTHOG_KEY`            | PostHog project key. Absent → capture no-ops, provider passes through. |
| `NEXT_PUBLIC_POSTHOG_HOST`           | PostHog host (default `https://us.i.posthog.com`). |

Retrieve the bearer token once for local dev:

```
gcloud secrets versions access latest \
  --secret=mqagent-api-token \
  --project=maplequery
```

Paste into `web/.env.local`. Do not commit `.env.local`.

Vercel injects env vars at build time; a deployed bundle is pinned to the
values present at build. Changing a var requires a redeploy.

---

## Local dev

Prereqs: Node ≥ 20, pnpm 10.

```
cd web
pnpm install
cp .env.example .env.local  # then fill in the bearer token
pnpm dev
```

App is at `http://localhost:3000`. Backend defaults to
`http://localhost:8080` when unset; either run agent-service locally or
point at the deployed Cloud Run URL.

Type-check and build:

```
pnpm typecheck
pnpm build
```

---

## Deployment

Vercel project: `maplequery-web`. Root directory `web/`. Framework preset:
Next.js. Build command: `pnpm build`. Install: `pnpm install --frozen-lockfile`.

- **Preview** on every PR touching `web/**`. URL pattern
  `https://maplequery-web-<hash>-<team>.vercel.app`.
- **Production** on merge to `main` touching `web/**`, at
  `https://maple-query.vercel.app`.
- **Rollback** via Deployments → prior deploy → Promote to Production.

The backend's `MQAGENT_CORS_ORIGINS` allow-list must include every FE origin
that will call the API from a browser. Production + `localhost:3000` are the
defaults; preview URLs are per-PR unique and require an ad-hoc allow-list
update (or point preview builds at a local backend).

---

## Testing posture

Tests are not exhaustive; the FE is a supporting surface and the loop is
verified independently. What ships:

- Type safety via `pnpm typecheck` (strict).
- Build validation via `pnpm build`.
- Manual smoke of chat, notebook, explorer, landing, and datasets against a
  live agent-service.

Formal unit/component/E2E coverage is a follow-up when the workflow demands
regression protection.

---

## What this is not

- Not a general BI tool. Rows tables only; no charts.
- Not shared or collaborative. One user, one browser, one localStorage scope.
- Not authenticated beyond the public bearer token baked into the bundle.
- Not mobile-optimized for notebook. Landing, `/politicians`,
  `/datasets` and their detail pages are responsive; chat works on a phone
  (thread + composer, no rails); explorer stacks its step chain above the
  result; notebook is desktop-first.
- Not internationalized. English UI, bilingual corpus.
