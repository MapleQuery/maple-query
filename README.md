# MapleQuery

Ask hard questions about Canada; get answers you can cite.

MapleQuery is an LLM research agent over what Canada's federal,
provincial and territorial governments publish. Ask in plain language
("How much has rent gone up since 2020?", "How did each party vote on
Bill C-4?", "How much did Canada give to Ukraine last year?"). It finds
the official source, reads the actual numbers, does the arithmetic
exactly, and answers with a link to every table, record, vote or page it
used. A live evidence panel shows each step.

**The rule:** government sources only, and a best-effort answer to
anything except questions about the system itself. Partial answers say
what they cover; they are not refused.

Live at **https://maple-query.vercel.app**.

## Sources

| Source | How it's read | Best for |
|---|---|---|
| **Statistics Canada** (~8,000 tables) | Live, Web Data Service API | Prices, GDP, income, jobs, population, housing, trade, government finance |
| **Federal proactive disclosure** | Nightly mirror in BigQuery (`facts.*`), reconciled to the publisher's row count | Exact totals over every grant and contribution, contract, travel and hospitality record |
| **open.canada.ca** | Live, CKAN search and DataStore API | Finding datasets; row lookups |
| **House of Commons** | Live, ourcommons.ca XML, LEGISinfo, Hansard XML | MPs, how each voted, bills and their status, recent speeches |
| **PM and premiers' profiles** | Weekly mirror in BigQuery (`curated.*`) from each government's disclosures | Expenses, contracts, votes, contributions, ethics filings of the 14 heads of government |
| **Government websites** | Live web search and document fetch, restricted to a government domain allowlist | Anything else a government publishes |

## How a question is answered

```mermaid
flowchart TD
    U([User question]) --> W["Web app (Next.js on Vercel)<br/>/api/mq relay adds the API token server-side"]
    W -->|SSE stream| G

    subgraph AS["agent-service (FastAPI on Cloud Run)"]
        G{"1. System guard<br/>patterns + gpt-5.4-mini<br/>(beside research)"}
        G -->|about the system| SC["Fixed refusal"]
        G -->|anything else| M{"2. Memory<br/>replay cache hit?"}
        M -->|hit| RP["Replay cached answer"]
        M -->|miss| R["3. Research (gpt-5.4, Responses API)<br/>every tool on every call<br/>40 s wrap-up · 75 s ceiling · ~$0.35 cap"]
        R --> T["StatCan · open.canada.ca · Parliament ·<br/>query_federal_spending · politician_profile ·<br/>government web search / fetch · calculate"]
        T --> R
        R --> C["4. Answer check<br/>gov links only · numbers must match tool output ·<br/>'at least' on partial coverage · coverage line"]
    end

    R -->|tool_started / tool_result| E["Evidence rail"]
    C --> A["Cited answer"]
    A --> N["Add to notebook"]
```

Detail: [`ARCHITECTURE.md`](ARCHITECTURE.md),
[`docs/services/semantic-enrich.md`](docs/services/semantic-enrich.md)
(pipeline, tools), [`docs/services/agent-service.md`](docs/services/agent-service.md)
(API), [`docs/services/web.md`](docs/services/web.md) (UI, notebook).

## Where things live

We run two kinds of thing: live API calls to government sources at
question time, and a few mirrors we store ourselves in BigQuery. Your
chats and notebooks stay in your browser for now; optional accounts on
Neon Postgres are planned.

```mermaid
flowchart LR
    B["Browser<br/>chats and notebooks in localStorage"] --> V["Vercel<br/>website, /api/mq relay"]
    V --> A["GCP Cloud Run<br/>agent-service"]
    A --> L["Government APIs, live<br/>StatCan, open.canada.ca, Parliament, gov sites"]
    A --> Q[("BigQuery mirrors<br/>facts.*, curated.*, StatCan title index")]
    A --> O["OpenAI"]
    J["Nightly and weekly<br/>Cloud Run Jobs"] --> Q
    V -.->|planned| N[("Neon Postgres<br/>accounts")]
```

The old open.canada.ca warehouse (`raw.rows`, ~87 GB) is still in
BigQuery as a dormant archive; the agent no longer queries it. Every
store, its size, and what reads and writes it:
[ARCHITECTURE.md, Where things live](ARCHITECTURE.md#where-things-live).

## Repo map

| Path | What |
|---|---|
| `services/semantic-enrich` | **The agent** (pipeline, tools, prompts, live-source clients, evals), plus dataset/column enrichment |
| `services/agent-service` | FastAPI wrapper: `/chat` SSE, `/politicians`, datasets, SQL; deployed to Cloud Run on push to `main` |
| `services/facts-load` | Nightly mirror of federal proactive disclosure into `facts.*` |
| `services/curate` | Weekly politician profiles (`curate politicians`); the dormant people spine |
| `services/ingest`, `services/warehouse-load` | Old warehouse path: open.canada.ca CSVs → GCS → `raw.rows` |
| `web` | Next.js app: chat + evidence rail, notebook, `/politicians` |
| `infra/terraform`, `infra/scripts` | Infra declarations and the idempotent scripts that create them ([INFRA](docs/INFRA.md)) |

## Checking the agent

Before merging anything that changes agent behaviour, run the truth eval
(fresh random questions every run, paired production vs. your branch on a
tagged no-traffic revision). See [`docs/EVAL.md`](docs/EVAL.md). Unit
tests: `cd services/semantic-enrich && uv run pytest tests/unit`.

## Working on this repo

If you're an agent, **read [`AGENTS.md`](AGENTS.md) before any task.**

If you're a human:

- [`AGENTS.md`](AGENTS.md): how agents should work in this repo.
- [`ARCHITECTURE.md`](ARCHITECTURE.md): how a question is answered, and the data layers.
- [`docs/index.md`](docs/index.md): the full doc index.

## Infra

The infra is already up. **Don't run `terraform apply`:** Terraform has
no state for this project and would try to recreate everything. See
[`docs/INFRA.md`](docs/INFRA.md). The Terraform tests run offline:

```bash
GOOGLE_OAUTH_ACCESS_TOKEN=fake terraform -chdir=infra/terraform test
```

## License

TBD.
