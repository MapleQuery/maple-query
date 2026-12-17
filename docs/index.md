# Docs index

## Architecture
- [Top-level architecture](../ARCHITECTURE.md): how a question is answered, live vs. mirrored data, storage contracts, known gaps.
- [Where things live](../ARCHITECTURE.md#where-things-live): diagram of every platform (Vercel, GCP, Neon, OpenAI, government APIs, the browser) and an inventory of every store: size, writer, reader, refresh, status.
- [Infrastructure](INFRA.md): Terraform declares, `infra/scripts/apply_*.sh` create (never `terraform apply`); deploys and schedules.
- [Evaluating agent changes](EVAL.md): `truth_eval.py`, checking sources are up, testing a branch on a tagged no-traffic revision.

## Services
- [`services/semantic-enrich`](services/semantic-enrich.md): the agent (best-effort pipeline, tools, live sources, evals), plus dataset/column enrichment.
- [`services/agent-service`](services/agent-service.md): FastAPI wrapper serving `/chat`, `/politicians` and friends on Cloud Run.
- [`services/facts-load`](services/facts-load.md): nightly typed mirror of the four federal proactive-disclosure tables (`facts.*`), reconciled to the publisher's row count; plus the StatCan title index.
- [`services/curate`](services/curate.md): the weekly politician profiles (`curate politicians`), and the people-spine commands (not run in production).
- [`web`](services/web.md): Next.js app (chat, evidence rail, notebook, `/politicians`).
- [`services/ingest`](services/ingest.md): CKAN ingestion job (GCS + run log). Old warehouse path.
- [`services/warehouse-load`](services/warehouse-load.md): GCS → BigQuery `raw.documents` / `raw.rows`. Old warehouse path; the agent's SQL tools over it are off by default.

## Design
- [Politician profiles](design/politician-profiles.md): the PM and 13 premiers, from government sources only; source registry, coverage statuses, weekly job.
- [People spine](design/people-spine.md) (**dormant**): a table of every MP to join contributions and expenses on. Built in code, never run in production; politician profiles is the live politician surface.
- [Accounts and Postgres](design/accounts-postgres.md) (**design; the Neon database `maplequery-db` exists, tables arrive with the accounts PRs**): optional sign-in (Neon Auth: email codes and Google), notebooks and chats synced to Neon Postgres as versioned jsonb, 30-day trash, snapshot share links.
- [Visual language](design/visual-language.md): the web app's "Canadian paper" look; colour, type and chart-palette tokens other surfaces style against.

## Policy
- [Reliability](RELIABILITY.md)
- [Security](SECURITY.md)

## UI concepts
- [MapleQuery concepts](UIUX/maplequery-concepts/README.md): clickable front-end mockups of the app's first design system; the current look is [Visual language](design/visual-language.md).
