# web

Next.js App Router frontend for MapleQuery. Deployed to Vercel, hits the
agent-service Cloud Run backend over SSE + REST. All conversation and
notebook state lives in the browser's `localStorage`. Sign-in is
optional ([Accounts](#accounts-sign-in)); syncing to an account is
not built yet.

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
│   ├── sign-in/         # optional sign-in (email one-time code)
│   ├── account/         # Export all, privacy note, Delete my account
│   ├── api/mq/          # relay to agent-service (Node runtime)
│   ├── api/auth/        # Neon Auth proxy; 404 when sign-in is off
│   ├── api/me/          # who is signed in, for the masthead
│   ├── api/shares/      # share links: create, list, update copy, revoke
│   ├── s/[token]/       # a shared notebook, read-only (see "Share links")
│   ├── api/account/     # delete my account
│   └── politicians/     # /politicians list + /politicians/[slug] profile
├── components/
│   ├── ui/              # shadcn-style primitives (Button, Input, Toast, …),
│   │                    # logo.tsx (Leaf / LogoMark / Wordmark) and page.tsx
│   │                    # (PageHeader, SectionHeading, StatTile, ErrorNotice,
│   │                    # EmptyState) shared by the browse pages
│   ├── layout/          # Site header (masthead) + footer
│   ├── evidence/        # Shared by chat and notebook:
│   │                    # Message, EvidenceRail, DatasetCard, DatasetChip,
│   │                    # ColumnList, SqlBlock, RowsTable,
│   │                    # CostBadge
│   ├── chat/            # ChatContainer + composer + conversation switcher
│   ├── notebook/        # NotebookContainer + ChartBlock + RichEditable
│   │                    # + FormatBar + ProseToolbar (source mode)
│   │                    # + chart downloads + MD/PDF/DOCX writers
│   ├── auth/            # SignInForm, AccountMenu (masthead)
│   └── marketing/       # Landing sections and static demos
├── lib/
│   ├── api.ts           # REST wrappers (politicians; one dataset by id,
│   │                    # for title backfill only)
│   ├── sse.ts           # POST-capable SSE via @microsoft/fetch-event-source,
│   │                    # dispatches typed AgentEvent unions after zod-validating
│   ├── types.ts         # zod schemas mirroring the agent event dataclasses
│   ├── chart.ts         # rows → spec → model → SVG string, no deps
│   ├── chart-theme.ts   # the one place chart colours, palettes and fonts live
│   ├── chart-plan.ts    # which charts a finished answer gets (planCharts)
│   ├── answer-check.ts  # re-derives an answer's rates from the tool's rows
│   ├── readable-money.ts # "$35.5 billion" for 8+ digit figures in prose
│   ├── number-format.ts # $703M, 6.3%, 2024–25, nice ticks
│   ├── datasets.ts      # tool results → ResultDataset (units, labels, coverage)
│   ├── workspace.ts     # NOTEBOOK_FIRST: the chat/notebook switch
│   ├── fields.ts        # column kinds, plain labels, amendment dedupe, money format
│   ├── columns.ts       # recognises loader-generated `__col_N` names
│   ├── notebook.ts      # block-shape helpers: export filter, chart source,
│   │                    # resolveChart (title, source line, notes)
│   ├── notebook-schema.ts # schemaVersion + migrateNotebook (stored shape)
│   ├── sections.ts      # a question + its charts as one unit (pure)
│   ├── titles.ts        # titleFromQuestion: a short headline, by rule
│   ├── rich-text.ts     # format bar commands + Markdown shortcuts (pure)
│   ├── answer-edit.ts   # answer edits, chunks, hidden parts, re-run versions
│   ├── edit-session.ts  # Esc cancels / leaving saves, for every editor
│   ├── prose.ts         # what a text block may contain + how it renders
│   ├── report.ts        # notebook → neutral document model (PDF + Word)
│   ├── result-rows.ts   # folds sql_executed's preview + the rows frames
│   ├── storage.ts       # localStorage, per-collection recency index; soft cap 50,
│   │                    # never evicts silently (see "Notebook sync")
│   ├── sync-state.ts    # mq:sync:v1:<kind>:<id> records: owner, baseRevision, dirty
│   ├── doc-sync.ts      # sync engine per kind (push, open, conflicts, import, Trash)
│   ├── notebook-sync.ts # notebook policy: ask Keep mine / Use theirs / Keep both
│   ├── conversation-sync.ts # chat policy: fast-forward or fork, never ask
│   ├── sync-client.ts   # the page's engines, wired to localStorage and /api/me
│   ├── share.ts         # projectForShare: what a share link may show
│   ├── dataset-titles.ts # package_id → title cache + backfill hook
│   ├── history.ts       # append helpers + 200-message wall
│   ├── highlight.ts     # shiki singleton for SQL highlighting
│   ├── config.ts        # NEXT_PUBLIC_* env reading + bearer header builder
│   ├── auth-client.ts   # browser Neon Auth client (same-origin /api/auth)
│   ├── safe-next.ts     # post-sign-in redirect allowlist
│   ├── utils.ts         # cn, uuid, formatters
│   └── server/          # server-only; the only code that touches Postgres
│       ├── auth.ts      # Neon Auth server, session → app user id
│       ├── auth-settings.ts # when sign-in is on (pure)
│       ├── relay.ts     # the /api/mq relay; builds upstream headers from scratch
│       ├── db.ts        # Neon HTTP driver (DATABASE_URL) + outage classifier
│       ├── envelope.ts  # the stored-document envelope check and size caps
│       └── repo.ts      # ALL SQL on user data; owner_id in every statement
├── db/migrations/       # NNNN_name.sql, idempotent, applied by pnpm db:migrate
├── scripts/             # db-migrate.mjs (CLI) + migrate-core.mjs (logic)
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
same face. The page texture is a viewport-fixed body background of two
neutral-grey SVG noise tiles (fine grain plus fibre mottle).

Browse pages (`/politicians` and its profile pages) open with
`PageHeader` and use `SectionHeading` / `StatTile` from
`components/ui/page.tsx`, so they read as one publication. The footer is
hidden on the full-height workbench surfaces (`/chat`, `/notebook`),
which size themselves to `100vh - 4rem`; the masthead keeps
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

The notebook is the workspace; chat is where a line of questioning
starts (it keeps multi-turn context, a notebook question does not). One
switch, `NOTEBOOK_FIRST` in `lib/workspace.ts`, sets the split; `false`
restores the earlier add-and-stay behaviour.

- **Open in notebook** under every answer adds it to the conversation's
  notebook (`StoredConversation.notebookId`; a new one the first time)
  and goes there. Opening the same answer twice does not add it twice.
  The menu: add and stay, a new notebook, or a recent one.
- An answer moves as *finished* blocks: the question, the answer with
  its citations, its data, and the charts `planCharts` picks
  (`lib/chart-plan.ts`, see "Which charts" below). Nothing re-runs, so
  the notebook shows the numbers just read, at no second cost.
- Every `source_data` the turn produced becomes a `ResultDataset`
  (`lib/datasets.ts`), carrying the publisher's units, plain labels,
  coverage (period, as-of, completeness from `tool_result.coverage`),
  notes, and flags for partial years. Charts read those; they never
  re-derive a number.
- **Open in notebook** (one label everywhere) in the chat header turns
  the whole conversation into one; an empty notebook offers recent
  conversations to import. Notebooks keep `source` and link back to the
  conversation. When an answer goes into a notebook that already has
  blocks, the notebook opens at it (`?focus=<blockId>`): scrolled to,
  selected and flashed once.
- **Show evidence** reopens any earlier answer's trace in the rail.

### /notebook · workspace
- A white sheet: the document as it will export. Ordered **text**
  (stored as Markdown), **question** (single-turn `/chat`) and **chart**
  blocks. All move (drag handle, the arrows, or Alt+↑/↓), duplicate,
  delete, and hide the same way.
- **Sections** (`lib/sections.ts`). A question and the chart blocks
  straight after it that draw from it (`sourceBlockId`) are one section:
  the question's toolbar moves, hides, duplicates ("Duplicate question
  and its 2 charts": the copies draw from the copied question) and
  removes all of it, and a chart's arrows move its section. Alt+↑/↓ and
  drag step over whole sections; a drop never lands between a question
  and its charts, and the "+" insert row sits only between units. A
  chart's own hide, duplicate and remove act on that chart. **Detach
  from question** (`detached: true`) makes a chart a block of its own,
  placed after the section; **Attach to its question** puts it back. A
  section is marked by a quiet rule down its left edge. Still one flat
  block list in storage: a section is read from it, never stored.
- **Titles** (`lib/titles.ts`). A notebook made from chat or from its
  first question is titled with a short headline made from the question
  by rule ("Which federal departments spent the most on travel in
  2024-25?" → "Federal department travel spending, 2024–25"): the
  question form comes off, a closing year becomes ", 2024–25", no model
  call, never "…". A stored title cut with "…" is cleaned on load. When
  the title still says what the first question says, that question is
  shown (and exported) as the title's subtitle, not a second heading.
- An **ask bar** under the sheet (and as the empty state): the question
  lands as a block, runs, and charts its data when it finishes
  (`onRunFinished` → `chartBlocksFor`), unless a chart of it exists.
- **Undo / redo** (⌘Z / ⇧⌘Z or Ctrl+Y, and header buttons) over
  whole-notebook snapshots (`lib/notebook-history.ts`). Typing in a text
  block or a chart title coalesces into one step; an answer edit is one
  step per paragraph or cell; a re-run is one step (undo takes back the
  re-run and whatever it led to). A run's streaming progress and result
  are not steps, and a run undone mid-stream discards its late result.
  History lives in **sessionStorage per notebook** (about 50 steps,
  blocks pooled so steps share storage), so it survives navigating away
  and reloading in the same tab. A saved history is used only if it ends
  at the notebook as saved; otherwise it is dropped. Inside a text field
  that has been typed in, the field's own undo applies; in a field not
  yet typed in, ⌘Z / ⇧⌘Z go to the notebook. Undo and redo never open
  editors or move focus. Steps that would change nothing are skipped.
- **Every destructive action has a toast with an Undo button**: removing
  a block, Restore original, resetting a chart, a re-run's new answer,
  using or dismissing a proposed answer. The Undo button undoes that
  change only; if something changed after it, the toast says to use the
  header Undo. Touch devices are never told about ⌘Z.
- **Two tabs.** A tab's save is checked against the save it last saw
  (`isStaleWrite`), and the `storage` event from another tab's save
  marks it stale at once: "This notebook changed in another tab ·
  Reload", and nothing more is saved from it.
- **A notebook URL this browser does not have** says "This notebook is
  saved on the device that made it. Ask the sender for the PDF." New
  notebooks are opened as `/notebook/<id>?new=1`, the only way to get a
  blank one.
- A question block shows the question as a heading, the answer with
  links and tables rendered, chips for the sources the answer cites
  (`citedSources`; a tool it called but did not draw on stays in the
  data panel), and its data and SQL behind **Data**.
- **One editing model for everything you write** (`components/notebook/rich-editable.tsx`,
  `lib/rich-text.ts`). Answer text and text blocks are both written in
  place, what you see being what is stored: click a sentence and type.
  Enter starts a new paragraph (in a list, the next item; Enter on an
  empty item ends the list), Shift+Enter a line break, Backspace at the
  start of a heading makes it a paragraph and at the start of a
  paragraph joins it to the one before. Typing `#`–`###`, `-` or `1.` and
  a space at the start of a line, or `**bold**` / `*italic*`, formats as
  you type. Leaving saves (one undo step), **Esc cancels** back to the
  text from when editing began (`lib/edit-session.ts`; the same for the
  title and table cells). Paste is plain text. The editor writes back
  Markdown (`blockMarkdown`), so the stored document, the exports and the
  re-run rules are unchanged. Table cells stay one-line editors (Enter
  or Tab moves on). Links carry a small ↗ that opens them (a tap on the
  link itself places the caret). A one-time hint above the first answer
  ("Click any sentence or number to edit", "Tap" on touch) goes after
  the first edit (localStorage `mq:hint:answer-edit:v1`). Clicking the
  question heading edits it ("Save wording only" keeps the answer;
  "Re-run as new answer" asks again).
- **One format bar** (`components/notebook/format-bar.tsx`) floats over
  whichever editor has focus: bold, italic, link (⌘K; http(s) and mailto
  only), bulleted list, numbered list, heading (H3 in an answer, H2 in a
  text block), and **Source**. On touch it docks above the keyboard with
  44px buttons. Its buttons never take focus, so the selection they act
  on survives. **Source** is the Markdown escape hatch: the whole answer
  (Save / Cancel, ⌘Enter / Esc) or the text block, with the older
  Markdown toolbar (headings, size, colour) over it.
- **Parts of an answer.** Each paragraph, list or table of an answer has
  two controls, in the margin beside it with a pointer and under it
  while editing on touch: **Keep out of the export** (`hiddenChunks`,
  stored beside the answer by the part's Markdown; not an edit, the part
  is dimmed and tagged "Not exported · Include", and the header counts
  it) and **Delete** (an edit: the answer is marked Edited and Restore
  original brings it back). Both have an undo toast. Deleting the
  answer's 35-row table keeps its chart: charts read the answer as
  returned, and "Chart this table" finds tables by content, not
  position. An edit to a hidden part carries the mark to what replaced
  it (Enter splitting it hides both halves).
- **Selection shows a block's toolbar.** Clicking or tapping a block (or
  moving focus into it) selects it: a frame and its toolbar (move,
  export on/off, duplicate, remove) appear; other blocks' toolbars are
  hidden and take no clicks. On touch the first tap selects and the
  second edits, so scrolling past a block never drops a caret in it.
  The block toolbar sits above a chart's own floating toolbar. On a
  coarse pointer every block-toolbar button, version arrow, Restore
  original and Re-run is at least 44px.
- **Provenance stays honest.** The edit is stored beside the answer
  (`editedText`); `result.assistantText` is never overwritten. Sources,
  datasets, coverage and the auto-charts are worked out from the answer as
  returned, so an edit cannot add or drop a citation or feed a chart. An
  edited answer shows an **Edited** label with **Restore original**, and
  the Markdown, PDF and Word exports add a note saying it was edited. A
  chart of an answer table that was edited by hand keeps the returned
  figures and says so in its notes.
- Not editable, by design: the sources and dataset chips, the coverage
  facts behind them, the data tables and SQL behind **Data** (the
  record of what was read), the notebook's created date and its link
  back to the conversation. Chart figures are edited through the chart
  editor (filter, labels, notes), never by typing numbers.
- Any block can be marked **hidden**: still in the editor, left out of
  the export. Hidden blocks are dimmed and tagged, and the header counts
  them. A chart of a hidden question still exports: the chart is the
  finding, the question the method.
- A single **Export** control: **PDF**, **Word** (see "Exported
  documents") and **Markdown**. Each opens with the full headline (a
  title cut with "…" is replaced by the whole question) and "Prepared
  <date>"; the file is named after the headline, cut between words.
- Text blocks share the answer's editor and format bar; colour and size
  are set in Source; see "Prose formatting".
- No dataset scope. Questions used to carry `scope_package_ids` from a
  picker; the agent pipeline ignores the field, so the picker, the scope
  chips and the "Ask about" offer were removed rather than left as
  controls that do nothing. Old notebooks keep the stored field; it is
  not sent.
- **Re-running never overwrites** (`startRerun` / `finishRerun` in
  `lib/answer-edit.ts`). The answer stays on screen while the question is
  asked again; the run streams into `rerun`, beside it. Then:
  - **edited answer**: the reply waits under it as a *proposed answer*
    with **Compare** (side by side), **Use this one** (the edited answer
    becomes a version, edits and all) and **Dismiss**;
  - **unedited answer**: the reply takes its place, the earlier answer is
    kept as a version (`versions`, `answerNo`), and the block says "New
    answer · your earlier answer is kept · Go back";
  - **a reply word for word the same** (the server's replay cache makes
    this common) adds no version: "Same answer as before · Ask
    differently…", which opens the question editor.
  The version switcher ("‹ Answer 2 of 3 ›") sits beside the question
  heading; the export follows the answer shown. "Re-running keeps this
  answer and your edits." is visible text beside the button, before the
  first re-run too. Charts reading the block redraw from the answer
  shown, because a chart holds a reference, not a copy. A run cut off by
  a reload (or a dropped connection) reads "This run was interrupted ·
  Try again", never a raw network error; the stream's error is ignored
  once the page is unloading.

### / · landing
- Laid out in the [visual language](../design/visual-language.md)
  (originally from `docs/UIUX/maplequery-concepts/`).
- The landing page is static: its stat band figures come from the docs
  (comments in `components/marketing/corpus-stats.tsx` name each source),
  and the hero, evidence and notebook demos all render one real answer
  frozen in `lib/demo-answer.ts`. Nothing on it waits for scroll or
  animation to fill in. It describes the answering pipeline in
  [ARCHITECTURE](../../ARCHITECTURE.md#how-a-question-is-answered);
  update the copy when that changes.

### Removed: /explorer and /datasets
Both were removed from the UI in 2026-12 (the explorer's prompt step
needed the warehouse SQL tools, which are off by default; the dataset
browser covered only the old CSV warehouse). `next.config.js` redirects
`/explorer*` and `/datasets*` to `/` permanently. Dataset ids in answers
and evidence cards now link to the dataset's page on open.canada.ca. The
`/api/mq` relay and the backend endpoints (`/sql/run`, `/datasets/...`)
are unchanged.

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

Text blocks are edited in place (`RichEditable`, see "/notebook ·
workspace"); Markdown stays what is stored. The editor never owns a
document model of its own: it renders the Markdown, lets the browser's
editing commands change the DOM, and on leaving walks the DOM back to
Markdown (`blockMarkdown` in `lib/answer-edit.ts`). A styled span keeps
its declarations in `data-prose-style` (the browser reports `style` as
rgb() and px), and any other span the browser makes while editing is
unwrapped, so only this vocabulary is ever written back. No editor
library: the three renderers downstream (screen, PDF, Word) already read
the one Markdown string, and the round trip is what is tested.

**Source** shows the Markdown with the older toolbar: pure string
transforms (`toggleWrap`, `setHeading`, `applySpanStyle`) over the
textarea, which is where size and colour are set. Toolbar controls
`preventDefault` on mousedown so clicking one does not blur the textarea
and destroy the selection being operated on, and the caret is restored
explicitly after each edit.

## Stored notebook document

A notebook is one JSON document (`StoredNotebook`, `lib/storage.ts`):
in localStorage under `mq:notebooks:v1:<id>` today, and the jsonb `doc`
of the `notebooks` table once accounts sync it
([accounts design](../design/accounts-postgres.md); its
`schema_version` column mirrors `schemaVersion`). Everything in it is
plain JSON; a section, a subtitle and an export are all read from it,
never stored.

| `schemaVersion` | Shape |
| -- | -- |
| absent (= 1) | Up to PR #84. A question may carry an inline `chart` (converted to a chart block); a title may be a question cut with "…". |
| 2 | Titles carry no stored "…". Optional, absent = as before: `hiddenChunks` on a question (and on each of its `versions`), `detached` on a chart. |

`migrateNotebook(raw)` (`lib/notebook-schema.ts`) is the one chain from
any older document to the current shape. It is pure, deterministic and
idempotent (a current document comes back unchanged with
`changed: false`), keeps a document from a newer build as it is, and
survives a damaged one (no blocks, junk entries). `notebooks.load`
migrates on every read; the notebook page writes a migrated document
back once (`saveMigrated`: same "last edited", same place in the list),
and `notebooks.migrateAll()` does every stored notebook so the list shows
cleaned titles. A new field is optional and means "as before" when
absent; a change that cannot be read that way bumps the version and adds
a step to the chain, with a fixture of the old shape in `web/tests/`.

---

## Exported documents

`lib/report.ts` walks the notebook once into a neutral model — headings,
paragraphs of runs, lists (ordered or not, with their start number),
code, tables, notes, charts — and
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

A chart goes in as its title and subtitle as text, the image, then its
notes and "Source: …" line as a caption, kept together (`unbreakable` in
pdfmake, `keepNext` in Word) so a chart never loses its source to the
next page. Word images carry alt text. Answer text keeps its links and
its Markdown tables. A question's rows are printed as a table (plain
headers, dollars formatted, six columns, 20 rows) only when no chart of
it and no table in the answer already shows them.

Charts are embedded as PNG in both. `docx` accepts SVG only alongside a
raster fallback and Word's own support is uneven; pdfmake takes data
URIs. `rasterizeSvg` awaits `image.decode()` rather than `onload` —
a decoded image is the actual precondition for drawing one, and getting
that wrong is what produced the broken-image PDF. A chart that will not
rasterise is skipped rather than failing the export.

What a reader gets, the same in all three formats (tested in
`web/tests/export.test.ts`):

- **Numbered lists stay numbered**: a pdfmake `ol`, a Word decimal
  numbering (`%1.`), each list its own instance so numbering restarts.
- **Citations stay apart**: a run of `[[A](u)][[B](u)]` reads
  "(A; B)", each still a link.
- **Headings stay with their text**: `keepNext`/`keepLines` on Word's
  heading styles; in the PDF `pageBreakBefore` moves a heading with
  nothing after it on the page, or one in the bottom 12%.
- **The agent's working stays in the notebook**: a sentence beginning
  "Arithmetic:" (and the citations closing it) is left out
  (`withoutArithmetic`).
- **Large dollar figures read in words** in running text
  (`$35,461,551,745.10` → "$35.5 billion", 8+ digits;
  `lib/readable-money.ts`), never in tables. The stored answer keeps the
  exact figure; on screen the words are an `<abbr>` whose title holds
  it, and editing the sentence without retyping the figure keeps it.
- **A column's alignment follows its figures**: right-aligned when 70%
  of its cells are figures, so one edited text cell does not flip it.
- **Markdown** has no base64: each chart is referenced as
  `<name>-chart-N.png` with alt text, and the PNGs download beside the
  `.md`. A question's raw tool rows are not printed in Markdown.

`docx` and `pdfmake` are both dynamically imported, so only the format
someone picks pays for its writer.

---

## Charts

No charting dependency: `lib/chart.ts` goes rows → **spec** → **model** →
standalone SVG **string**, and the same string is what the screen shows,
what PNG/SVG downloads contain, what Markdown embeds and what the PDF and
Word writers rasterise. They cannot disagree.

**Form** (`inferChartSpec`, tested in `web/tests/chart.test.ts`):

- Several StatCan series, or one row per period with a percent, a
  StatCan source or more than 12 periods → **line**.
- Two or more `sum_*` parts of a whole, each at least 5% → **stacked bar**.
- Otherwise **bar**: horizontal and sorted largest first for names
  (departments, recipients), vertical columns in time order for fiscal
  years. More than 12 named bars defaults to the top 10; periods are
  never cut by default. Any cap is said, and "Showing 10 of 35 · Show
  all" sits under the chart. Changing the form never trims: a 47-month
  line switched to columns keeps 47 columns.
- **Time** (`temporalKey` in `lib/fields.ts`): years, fiscal years
  (`2024-25`), ISO months (`2024-01`, read as January, not a fiscal
  year), and quarters (`Q1`, `2025 Q3`, `Q2 2025`, `2025-26 Q1`) sort
  chronologically and allow a line. Date columns can be grouped by
  quarter as well as year and fiscal year.
- No pie. A **table** is always available, and is the only form when a
  chart would mislead (one group).

**Which charts** (`planCharts`, tested in `web/tests/chart-plan.test.ts`).
No chart beats a junk chart; at most three, most relevant first:

1. A table in the answer's Markdown that matches a tool dataset (same
   row labels, same figures within 2%) decides the measure and the rows:
   the chart draws the column the table is sorted by, filtered to the
   groups the table lists. The numbers drawn are still the tool's.
2. Otherwise a cited dataset whose measure matches the question's words.
   Subcategory columns stack only when they sum to a total column in
   every row (`componentColumns`).
3. Otherwise no chart. A web-only answer gets none.

**The measure the question asked for.** When the answer prints a table
of rates the tool did not return (CPI year-over-year from the index),
`matchDerivedTable` (`lib/answer-check.ts`) recomputes the change over
12 periods (or 1) from the tool's rows; if 90% of the printed values
agree within their rounding, the auto chart draws the answer's table
(`answer:<n>`) and says "Checked: …". A rate question never auto-charts
a raw level. Years in the question ("from January 2024") set the
chart's period.

**Never sum across record types.** Rows with a kind column
(`record_type`, `expense_type`, …) holding more than one value are not
added together: no auto chart, and a chart that would sum them shows
"Not charted: these rows mix kinds of record" with one button per kind
(`ChartOverrides.where`). "Add chart" filters to the kind the question
names ("travel") and says "Only travel records" in the notes.

A ranking is drawn only from rows ranked by the drawn measure
(`ResultDataset.rankedBy`, from the query's sort) or holding every
group (`allGroups`); never from a partial or unsorted slice. Record
counts chart only when the question asks how many.

**Magnitude**: a column name or header that carries one (`_kdollars`,
`_thousands`, `_millions`, `($000)`, `x 1,000`) is scaled to base units
before drawing (`columnMagnitude`, `ChartContext.scales`) and dropped
from the label. StatCan values are not rescaled: the backend's
`scale_value` already applied the scalar factor.

**Numbers** (`lib/number-format.ts`): `$703M`, `$42.7M`, `$4,938` in
full under $10K, `6.3%`, fiscal years as `2024–25`, one tick scale per
axis on 1/2/2.5/5 steps. Values are never recomputed beyond summing rows
the publisher already reports per group; amendments collapse to the
latest per contract and cumulative rows are excluded, both noted.

**Titles read like a person wrote them**: measure, qualifiers, place,
period ("Unemployment rate, age 15+, Canada, 2015–2024", "Ontario health
spending, 2016–2025"; `humanSeriesTitle`). The StatCan table's full name
is in the source line only.

**Every chart says where it came from.** `resolveChart` in
`lib/notebook.ts` gives the title, a subtitle (filters, period), notes
(top N of M, partial years marked `*`, the publisher's caveats) and a
`Source: <publisher>, <table> · <period> · updated <date>` line. Partial
values are hatched and footnoted.

**Look**: colours live only in `lib/chart-theme.ts`. Six categorical
hues in fixed order: Team D's St. Lawrence blue, maple red and prairie
gold, plus a teal, violet and green chosen because Team D's slots 4-6
fail the dataviz validator's chroma and colour-blind separation checks
as a run. The order passes every check on card stock, page stock and
white. A series keeps its colour when others are hidden. One typeface,
IBM Plex Sans: on screen the SVG inherits `--font-sans`; exports embed
the TTFs served from `public/fonts/` (OFL), fetched only on export
(`lib/export-fonts.ts`): `@font-face` inside the SVG before it is drawn
to a canvas, a pdfmake vfs font for the PDF (Roboto if a face fails to
load), and an embedded font in the DOCX. A downloaded SVG names Plex
and falls back to the system sans, to stay small. Thin marks, 2px gaps, recessive grid, direct labels
at line ends and bar tips, tabular numerals. The chart is drawn at the
width it is shown, so labels stay legible on a phone.

**Editing** writes `ChartOverrides` only, so an untouched chart keeps
the inference and a re-run re-infers. The hover toolbar keeps the quick
controls (type, sort, top N, size, download); **Edit** opens one editor
(`components/notebook/chart-editor.tsx`, state mapping in
`lib/chart-editor.ts`, tested in `web/tests/chart-editor.test.ts`),
placed as described under "Guards" below:

- type (bar, column, line, stacked bar, table; a form that does not fit
  is disabled with the reason), table, category field, value field with
  its unit, series for line/stacked (same unit only);
- combine rows: none, sum, average, count. Sum and average only for
  additive units (dollars, counts), and the chart then says so;
- filter: include/exclude groups, or a period range on a time axis;
  sort and top N;
- title, subtitle, both axis labels, value labels, legend top/bottom/off,
  number format (auto, K/M/B, full, %);
- highlight one category in red with the rest in ink; short notes
  pinned to a bar or point; reset.

Guards: "%" is offered only for percent columns (disabled with the
reason, and a stored "%" on dollars is ignored); value sort is disabled
on a line with the reason; **Show** offers 3, 5, 10, All or a number,
"First N" when smallest first; colours: Standard, Neutral, Canadian red
accent, Colour-blind safe (Okabe–Ito), all from `chart-theme.ts`. One
chart uses one precision. Column names that will not fit in two lines
turn the chart to bars across; the highlighted period is always
labelled; axis labels never touch. The editor opens on the chart type
(never Reset), Esc closes it, type buttons carry `aria-pressed`, rows
are 44px on touch, and the Table list is grouped by question. At
1280px and up it is a panel beside the chart; below, it sits under a
chart that stays pinned in view (when the chart is short enough); on a
phone it is a half-height sheet with a live mini-preview.

The source line and coverage notes are not editable. Every change is
one undo step (text coalesces), persists with the notebook, and reaches
every export through `resolveChart`.

**Adding a chart**: the insert row's **Chart** lists every table in the
notebook (`notebookTables`: tool datasets with numbers, plus tables
parsed from answers, `answer:<n>`), and each Data table and each table
in an answer has **Add chart**. The new chart opens drawn with
`defaultChartOverrides` (subtotal rows excluded) and its editor open.
A chart of an answer table draws the answer's printed figures and says
so in its subtitle ("As printed in the answer, from <table>") and source
line. **Chart this table** never makes a second chart of the same
table: it scrolls to the existing one and flashes it
(`chartOfAnswerTable`; the same `revealBlock` select-and-flash as `?focus=`). No new queries. Per chart:
**PNG** (2×), **SVG**, **CSV** (the drawn numbers, unformatted, UTF-8
with BOM).

**A chart is a block holding a reference** (`sourceBlockId`, plus
`datasetId` when its question read several tables). Dangling states
(source deleted, not run, below the chart) render plainly with a picker.
`migrateInlineCharts` converts the older inline-chart shape on load.

`RowsTable` uses the same field profiles (`lib/fields.ts`): plain
headers, formatted dollars, noise columns behind a toggle, a totals row.

---

## Dataset titles

`lib/dataset-titles.ts` keeps a `package_id → title` map so no surface has
to print a UUID at the user. It is filled for free from places that
already carry titles: `datasets_ranked` stream frames and
`GET /datasets/{id}`. (The `GET /datasets` list fed the notebook scope
picker, which was removed.) The map is cached in
localStorage under `mq:dataset-titles:v1` and read through
`useDatasetTitles(ids, known?)`.

An id still unknown after all that — a scope pinned by an older notebook, a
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
every request at `/api/mq/*`, and `app/api/mq/[...path]/route.ts` (Node
runtime, `maxDuration = 300`, the Hobby maximum; logic in
`lib/server/relay.ts`) relays the paths the app uses (`chat`, `sql/run`,
`corpus/stats`, `datasets/...`) to Cloud Run, adding the bearer token
server-side and streaming SSE straight through. Anything else is a 404.
When the browser goes away mid-answer (Next cancels the response body,
or `req.signal` aborts), the `/chat` relay aborts its upstream fetch and
calls `POST /chat/cancel` with the random `X-MQ-Turn` id it put on that
request. The call runs under Next's `after` (Vercel `waitUntil`). The
cancel call is needed because Cloud Run's front end doesn't pass the
disconnect on to agent-service, which then stops the turn instead of
paying for the rest of it ([agent-service](agent-service.md#client-disconnect)).
`tests/relay.test.ts` checks both over a real socket. The log lines are
`relay_turn_cancel {status, cancelled}` and `relay_turn_cancel_failed`.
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
| `DATABASE_URL`, `NEON_AUTH_BASE_URL` | Injected by the Neon integration (Production, Development). Server-only. See [INFRA](../INFRA.md#neon-postgres-web-accounts). |
| `NEON_AUTH_COOKIE_SECRET`            | Signs the session cookie cache. Server-only, Sensitive, Production in Vercel; generate your own for local dev. |
| `AUTH_GOOGLE_ENABLED`                | `1` shows "Continue with Google". Off until our own OAuth client is set up. |
| `MQ_AUTH_DISABLED`                   | `1` turns sign-in off (kill switch). |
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

## Accounts (sign-in)

Optional sign-in through **Neon Auth** (Managed Better Auth), email
one-time codes only for now ([design](../design/accounts-postgres.md#2-auth)).
Everything works signed out. Signed in, notebooks and chats sync (below).

- **When it's on.** `lib/server/auth-settings.ts`: only when
  `NEON_AUTH_BASE_URL` and a 32+ char `NEON_AUTH_COOKIE_SECRET` are set,
  `VERCEL_ENV` is not `preview`, and `MQ_AUTH_DISABLED` isn't `1`.
  Off means `/api/auth/*` is 404, `/api/me` says `{enabled:false}`, the
  masthead shows no account control and `/sign-in` says sign-in isn't
  available. Previews are also not connected to the database in Vercel.
- **Flow.** `/sign-in` (`components/auth/sign-in-form.tsx`): email →
  `emailOtp.sendVerificationOtp({type:"sign-in"})` → code →
  `signIn.emailOtp`. Codes come from Neon's shared sender
  (`auth@mail.myneon.app`); they can be slow or land in spam. The
  browser talks only to our same-origin `/api/auth/*` proxy. Email +
  password is **disabled** in Neon Auth, so nobody can pre-register an
  address with a password. Google: the button is ready behind
  `AUTH_GOOGLE_ENABLED=1`.
- **Session.** HttpOnly `__Secure-neon-auth.session_token` plus a signed
  5-minute `session_data` cache. Without the token cookie the server
  answers "signed out" itself, so anonymous traffic never reaches Neon.
- **Identity to agent-service.** The relay builds upstream headers from
  an empty object: `Content-Type`, `Accept`, the server's bearer token,
  and `X-MQ-User: <app_users.id>` only when the server-side session has a
  user (`app_users` row created lazily, idempotently). A browser-sent
  `X-MQ-User`, `Authorization` or cookie never goes upstream
  (`tests/relay.test.ts`). If the session or database lookup fails, the
  question is still answered, anonymously, and `relay_user_unresolved`
  is logged. A browser-sent `X-MQ-Turn` is dropped too; the relay sets
  its own.

## Database (accounts)

Optional accounts keep notebooks, chats and share links in Neon
Postgres ([design](../design/accounts-postgres.md); resource, env vars
and the migrations runbook in [INFRA](../INFRA.md#neon-postgres-web-accounts)).
Anonymous use never touches the database.

- **One door.** All SQL is in `lib/server/repo.ts` (`createRepo(db)`).
  Functions on notebooks, chats and shares take `ownerId`
  (`app_users.id`, from the session, never from the request) first, and
  every statement filters `owner_id = $1`. Keys are `(owner_id, id)`.
  `getSharedNotebook` and `shareIsLive` (by token hash) and `purgeTrash`
  (cron) are the allowlisted exceptions.
- **Mechanical.** `tests/db-structure.test.ts` parses `repo.ts` and fails
  on a statement without `owner_id = $1`, on a driver import outside
  `lib/server/` and `scripts/`, and on a `"use client"` module importing
  `lib/server/`. `tests/migrate.test.ts` checks the runner and that every
  migration's `CREATE`/`DROP` is guarded.
- **Documents are opaque.** The server checks only the envelope (`id`,
  `title`, `blocks` or `history`, integer `schemaVersion`, size) in
  `lib/server/envelope.ts`, and stores `doc` as sent. Caps: 2 MB per
  document, 200 live notebooks and 200 live chats, 100 MB per account
  (trash and share snapshots included), 20 per import call, 50 active
  share links. A refusal is a named `RejectReason`, never a silent drop.
- **Idempotent writes.** A write whose bytes hash the same as the stored
  copy is a no-op; creates and imports are insert-if-absent; trash,
  restore, revoke and delete-forever are no-ops the second time.

### Account API

All `runtime = "nodejs"`, all `Cache-Control: private, no-store`, all
need a session (`requireUser` in `lib/server/session.ts`: 404
`accounts_off`, 401 `signed_out`, 403 `account_deleting`). One
implementation for both kinds in `lib/server/doc-api.ts`; the route
files under `app/api/notebooks` and `app/api/conversations` only wire
it to the session and database.

| Route | Does |
|---|---|
| `GET /api/<kind>` (`?trash=1`) | List `id, title, revision, updatedAt, deletedAt` |
| `GET /api/<kind>/:id` | The document, `ETag: "<revision>"` |
| `PUT /api/<kind>/:id` | Body: the document JSON. `If-Match: "<rev>"` or `If-None-Match: *`; else 428. 200 `{revision, noop}`, 409 `{current}`, 422 `{reason}` |
| `DELETE /api/<kind>/:id` | To Trash; needs `If-Match`. `?forever=1` deletes from Trash |
| `POST /api/<kind>/:id/restore` | Out of Trash |
| `POST /api/<kind>/import` | `{items: [{id, doc: "<json text>"}]}`, ≤ 20; per item `imported`, `already_imported`, `conflict` or `rejected` |
| `GET /api/cron/purge-trash` | Vercel Cron, daily (`web/vercel.json`); `Authorization: Bearer $CRON_SECRET` or 401 |

Mutations call `assertSameOrigin` first (`Origin` must be this site;
bodies must be `application/json`): a structural test checks every
mutating route. Database outages answer `503 {reason: db_unavailable |
db_suspended}` with `Retry-After`; refusals log `notebook_rejected` /
`conversation_rejected` with the owner id, document id, bytes and reason.

## Notebook and chat sync

Signed in, `localStorage` stays the working copy and the account is the
durable one ([design §4](../design/accounts-postgres.md#4-sync-model)).
One engine, `lib/doc-sync.ts` (pure, tested with a fake server in
`tests/notebook-sync.test.ts` and `tests/conversation-sync.test.ts`),
configured per kind by `lib/notebook-sync.ts` and
`lib/conversation-sync.ts`, wired to the browser by `lib/sync-client.ts`
and started from the root layout (`components/sync/account-sync.tsx`).
Notebooks are described below; chats differ only where noted under
**Chats**.

- **What syncs.** A notebook made while signed in, or added through the
  import offer. Each has a record `mq:sync:v1:notebooks:<id>` =
  `{owner, baseRevision, dirty, rejected?}`. An older local notebook
  stays local until added.
- **Push.** Every `notebooks.save` marks the notebook dirty; a `PUT`
  goes 2 s after the last edit, and on page hide and page load. 409 →
  conflict banner (Keep mine / Use theirs / Keep both; pushes pause until
  then; Use theirs puts this device's copy on the undo stack). 409 on a
  trashed copy with local edits → restore, then push. 422 → `Not synced
  · <reason>`, kept, retried after the next edit. Network or 5xx →
  retry after 2, 5, 15, 30, 60 s, at most 10 times per page.
- **Open.** `GET` the account's copy: fetch it if missing here, take a
  newer one silently when there are no local edits, conflict when
  there are. In Trash: the page offers Restore.
- **List and Trash.** The sidebar adds the account's notebooks that
  aren't on this device ("in your account"), drops local copies trashed
  elsewhere (unless edited here), and has a Trash section (Restore,
  Delete forever). Deleting a synced notebook moves it to Trash; if the
  account can't be reached it is not deleted.
- **First sign-in.** `components/sync/import-offer.tsx`: "Add the N
  notebooks on this device to your account?" Add all / Choose… / Not
  now. Not now is remembered per account; the account menu keeps "Add N
  notebooks from this device". Import is insert-if-absent, 20 per call.
- **Sign-out.** Unsynced changes are pushed first; if that fails the
  menu offers "Try syncing again" or "Sign out, keep them here". Then
  this account's synced copies are removed from the browser; unsynced
  ones stay as local notebooks.
- **localStorage limits never drop anything silently.** `storage.ts`
  evicts only an entry the account holds unchanged (`isEvictable`).
  Over 50 entries otherwise, it keeps them and raises
  `STORAGE_PRESSURE`; when the browser is full the write fails and does
  the same. `components/sync/storage-notice.tsx` names the oldest
  entries, offers a JSON download, and removes them only after that and
  a click (`tests/storage-evict.test.ts`).
- **Chats.** A chat is saved (and pushed, 0.3 s later) once per
  finished turn and when it's linked to a notebook; a streaming turn is
  never pushed. Both copies changed → merged by their user messages, no
  banner: one a prefix of the other → keep the longer (notebook link
  merged, newer title); diverged → the account's copy stays and this
  device's is saved as a new chat "… (continued on this device)", with a
  toast linking it. `history` and `evidenceByTurnId` are never
  rewritten. Over 2 MB → "too long to sync", kept here, with Open as
  notebook / start a new chat. The chat list adds the account's chats
  and a Trash, like notebooks. The import offer and sign-out cover both
  (notebooks first, so a chat's notebook link resolves).
- **Not yet.** A signed-out Trash in
  localStorage isn't built (delete still removes at once when signed
  out); `/notebook` opens the newest *local* notebook.

## Testing posture

Tests are not exhaustive; the FE is a supporting surface and the loop is
verified independently. What ships:

- Type safety via `pnpm typecheck` (strict).
- `pnpm test`: chart-form selection, number and fiscal-year formatting,
  CSV and SVG output, run against captured `/chat` SSE responses in
  `web/tests/fixtures/`. Plain `node --test`; `tests/register.mjs` lets
  Node run the TypeScript directly, so no test framework is installed.
- `pnpm test` also runs the database structural tests and the migration
  runner against a fake executor (no network).
- `pnpm test:db`: `lib/server/repo.ts` against a real Postgres at
  `TEST_DATABASE_URL` (a throwaway Neon branch, see INFRA). Skipped when
  the variable is unset. Rows are scoped to `test:<run id>:` users and
  deleted at the end.
- Build validation via `pnpm build`.
- Manual smoke of chat, notebook, landing and `/politicians` against a
  live agent-service.

Formal unit/component/E2E coverage is a follow-up when the workflow demands
regression protection.

## Share links

Signed in, a notebook's **Share** (`components/share/share-menu.tsx`)
makes a read-only link ([design §5](../design/accounts-postgres.md#5-share-links)).

- **What's shared** is a snapshot made on the server, from the
  account's copy, by `projectForShare` (`lib/share.ts`): the document
  as exported (hidden blocks and parts gone, edits applied and marked
  Edited, sources frozen to the cited ones), without chat ids, earlier
  versions or the original wording of an edited answer. `FIELDS` in
  `lib/share.ts` classifies every stored field; `tests/share.test.ts`
  fails when a field is added to `lib/storage.ts` without a decision.
  Sharing a notebook that's only on this device adds it to the account
  first.
- **The link** is 32 random bytes; the server keeps only its SHA-256
  and returns the URL once. This browser keeps the tokens it was given
  (`mq:shares:v1:<notebookId>`) so **Copy link** works again here; a
  link made on another device is listed and can be updated or revoked.
  **Update shared copy** replaces the snapshot behind the same URL;
  **Revoke** ends it. 50 active links per account.
- **The page** (`app/s/[token]/page.tsx`) renders the snapshot with
  `buildReport`, the document the PDF and Word exports build, as HTML
  (`components/share/shared-report.tsx`): text is escaped, only http(s)
  links are kept, charts are `data:` SVG images. Readers can download
  PDF, Word or Markdown and **Copy to my notebooks** (a new local
  notebook; the Edited marks travel, with nothing to restore).
- **Headers** (`next.config.js`): `Cache-Control: private, no-store`,
  `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`.
- **Dead links are a real 404.** The root `app/loading.tsx` makes pages
  stream, so `notFound()` in the page would answer 200. `proxy.ts`
  (matching `/s/*` only) asks `shareIsLive` first and rewrites a revoked,
  trashed or unknown token to the site's 404; all three look the same.

## Account page

`/account` (signed in; linked from the account menu): **Export all**,
the privacy note (what's stored, where, Trash) and **Delete my
account**.

- **Export all** (`lib/export-all.ts`) builds one JSON file in the
  browser from the account API, a document at a time (no single
  response holds 100 MB): live items, then Trash, then items only on
  this device; an item with unsynced changes is exported as this
  device's copy. A failed request fails the export rather than leaving
  items out.
- **Delete my account** (type the email to confirm; `POST
  /api/account/delete`, `lib/server/account-api.ts`):
  1. mark `app_users.deleted_at`; every account request now answers
     403 `account_deleting`;
  2. delete every notebook, chat and share, Trash included;
  3. delete the Neon Auth user through the Neon management API
     (`lib/server/neon-admin.ts`; Neon Auth's own `delete-user` is
     disabled), which needs `NEON_API_KEY`;
  4. the page removes this account's synced copies (unsynced ones stay)
     and signs out.
  Each step is idempotent. If 2 or 3 fails, any later request from that
  session (`requireUser` → `resolveOwner`) runs them again. The marked
  `app_users` row stays as a tombstone, so a session the auth server
  still honours can't start a fresh account under the old id; the daily
  purge removes tombstones after a day.

---

## What this is not

- Not a general BI tool. Charts are of what an answer read, not a free-form chart builder.
- Not collaborative. One user per notebook; no live co-editing. A
  share link is a read-only snapshot.
- Not synced when signed out: everything stays in this browser.
- Not mobile-optimized for notebook. Landing and `/politicians` (list
  and profiles) are responsive; chat works on a phone (thread + composer,
  no rails); notebook is desktop-first.
- Not internationalized. English UI, bilingual corpus.
