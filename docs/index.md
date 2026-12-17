# Docs index

## Architecture
- [Top-level architecture](../ARCHITECTURE.md)

## Services
- [`services/ingest`](services/ingest.md): CKAN ingestion job (GCS + run log).
- [`services/warehouse-load`](services/warehouse-load.md): GCS → BigQuery `raw.documents` / `raw.rows`.
- [`services/semantic-enrich`](services/semantic-enrich.md): dataset/column enrichment, and the agent (pipeline, tools, live sources, routing, evals).
- [`services/facts-load`](services/facts-load.md): nightly typed mirror of the four federal proactive-disclosure tables (`facts.*`), reconciled to the publisher's row count; plus the StatCan title index.
- [`services/curate`](services/curate.md): Normalize (M3), the curated people, terms and linked contributions tables, and the weekly politician profiles.
- [`services/agent-service`](services/agent-service.md): FastAPI wrapper serving `/chat` and friends on Cloud Run.
- [`web`](services/web.md): Next.js app (chat, evidence rail, notebook, explorer).

## Design
- [People spine](design/people-spine.md): a politician table in `curated` to join contributions, lobbying and expenses on.
- [Politician profiles](design/politician-profiles.md): the PM and 13 premiers, from government sources only; source registry, coverage statuses, weekly job.

## Policy
- [Reliability](RELIABILITY.md)
- [Security](SECURITY.md)
