# MapleQuery — Concept Prototypes

Static HTML/CSS prototypes for **MapleQuery**, a conversational BI platform that turns
Canadian government open data into plain-language answers and browsable tables.

These are clickable, front-end-only mockups (no backend). They explore two core tools
and three richer "concept" directions built on top of them.

## Quick start

No build step. Everything is static HTML styled with the Tailwind CDN and Google Fonts,
so it needs an internet connection to render but nothing to install.

- **Easiest:** open `index.html` in any modern browser.
- **Or serve locally** (avoids any file:// quirks):

  ```bash
  python3 -m http.server 8000
  # then visit http://localhost:8000
  ```

Start at **`index.html`** — it's the hub that links to every other page.

## Page map

`index.html` is the entry point. Each page below links back to it, and each concept
demo links to its own "About" landing page.

| Page | Role | Description |
|------|------|-------------|
| `index.html` | **Hub** | "Choose a Concept" — links to all tools and concepts |
| `simple-chat.html` | Core tool | **Ask** — a friendly RAG chatbot that returns clear, sourced answers |
| `data-viewer.html` | Core tool | **Data viewer** — browse official datasets as clean, searchable tables |
| `concept-1-landing.html` | Concept 1 landing | Intro for "Chat + evidence rail" |
| `concept-1-chat-evidence.html` | Concept 1 demo | Conversation with a persistent source panel; every claim is a traceable footnote |
| `concept-2-landing.html` | Concept 2 landing | Intro for "Notebook workspace" |
| `concept-2-notebook.html` | Concept 2 demo | A document of prose + live query blocks that promotes into a sourced report |
| `concept-3-landing.html` | Concept 3 landing | Intro for "Split explorer" |
| `concept-3-explorer.html` | Concept 3 demo | NL chat beside a spreadsheet, with each transform shown as an editable step |
| `maplequery-logo.html` | Standalone | Logo / wordmark exploration (not linked from the hub) |

## Navigation

```
index.html  (hub)
├─ Core tools
│  ├─ simple-chat.html
│  └─ data-viewer.html
└─ Concept explorations  (landing → demo)
   ├─ concept-1-landing.html → concept-1-chat-evidence.html
   ├─ concept-2-landing.html → concept-2-notebook.html
   └─ concept-3-landing.html → concept-3-explorer.html

maplequery-logo.html   (standalone, not in nav)
```

## Tech notes

- Plain HTML with [Tailwind CSS](https://tailwindcss.com/) via CDN — no bundler or package manager.
- Fonts (Fraunces, Inter, Fira Code, JetBrains Mono) loaded from Google Fonts.
- Interactions in the demos are prototyped in vanilla JavaScript inline in each file.
- Respects `prefers-reduced-motion` for accessibility.
