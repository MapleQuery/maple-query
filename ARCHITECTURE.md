# Architecture

MapleQuery's job is to take open government data, land it durably in
GCS, catalog it in BigQuery, then make it queryable via an LLM agent.
The pipeline is **staged**: each stage owns one transformation and
hands off through versioned storage (GCS prefixes or BigQuery tables),
never through direct calls.

---

## Stages

```
            ┌─────────┐   ┌────────────────┐   ┌────────────────┐   ┌───────────┐
 CKAN ────▶ │ Ingest  │──▶│ Extract        │──▶│ Enrich         │──▶│  Agent    │──▶ answers
(open.      │ (M1)    │   │ warehouse-load │   │ semantic-enrich│   │ (M4)      │
 canada.ca) └────┬────┘   │ (M2)           │   │                │   │ semantic- │
                 ▼        └───────┬────────┘   └───────┬────────┘   │ enrich +  │
       gs://maplequery-raw        ▼                    ▼            │ agent-    │
                           bq.raw.documents     bq.semantic.datasets│ service   │
                           bq.raw.rows          bq.semantic.columns └─────┬─────┘
                           bq.raw.column_index  (summaries+embeddings)    │ live APIs
                                                                          ▼
                                         StatCan WDS · open.canada.ca DataStore · ourcommons.ca / LEGISinfo

                   ┌──────────────┐
  openparliament ─▶│ Normalize    │ ──▶ bq.curated.people / person_names /
  raw/ EC archive ▶│ (M3) curate  │     person_terms / person_contributions
  14 governments' ▶│              │ ──▶ bq.curated.politicians / politician_names /
  disclosures      └──────────────┘     office_terms / politician_records /
  (weekly job)                          source_coverage
```

| Stage | Service | Status |
| -- | -- | -- |
| Ingest (M1) | `services/ingest` | Built. CKAN `package_search` by subject/format/org → GCS + run log. CSV only in practice: there is no archive (ZIP) extraction. |
| Extract (M2) | `services/warehouse-load` | Built. Run log → `raw.documents` (MERGE on `document_id`); CSV bodies → `raw.rows` (one JSON row per CSV row). |
| Enrich | `services/semantic-enrich` | Built. Per-dataset and per-column descriptions + embeddings → `semantic.*`, used for dataset search. |
| Agent (M4) | `services/semantic-enrich` (loop, tools, prompts) served by `services/agent-service` | Built and deployed (Cloud Run, on push to `main`). Reads the warehouse with guarded SQL and three live APIs. |
| Facts (proactive disclosure) | `services/facts-load` | Built. Nightly Cloud Run Job: open.canada.ca bulk CSVs (grants, contracts, travel, hospitality) → typed `facts.*`, swapped whole only when the loaded row count matches the publisher's; read by the agent's `query_federal_spending`. See [facts-load](docs/services/facts-load.md). |
| Normalize (M3) | `services/curate` | Built: `curate people` (openparliament.ca → `curated.people`, `person_names`, `person_terms`) and `curate contributions` (Elections Canada archive → `curated.person_contributions`). Run by an operator. `curate politicians` (14 governments' disclosures → the five politician-profile tables) runs as a weekly Cloud Run Job. Design: [people spine](docs/design/people-spine.md), [politician profiles](docs/design/politician-profiles.md). |

### Live sources (no ingest)

Not every public dataset should be mirrored. Statistics Canada already
serves its ~8,000 official tables through a public API (the Web Data
Service), current to the day, with full metadata. The agent reads those
tables at question time (`clients/statcan.py`, `core/statcan_tools.py`
in `services/semantic-enrich`) instead of copying them into BigQuery:

- **Warehouse** (ingest → BigQuery): open.canada.ca CSVs that have no
  query API: grants, contracts, travel and hospitality, departmental
  program data. Row-level records, queried with SQL.
- **Live** (StatCan WDS): economy- and population-wide statistics: CPI,
  GDP, income, jobs, population components, housing starts, trade by
  country, government finance. Fetched per series, cited to the table.
- **Live** (open.canada.ca CKAN DataStore): the full proactive-disclosure
  tables (grants and contributions, contracts over $10K, travel,
  hospitality), including the multi-GB files the warehouse never held.
  CKAN filters server-side; grouping, sums and amendment de-duplication
  run in `core/opencanada_tools.py` over at most 30,000 matching rows.

- **Live** (ourcommons.ca XML, LEGISinfo JSON, Hansard sitting XML): the
  House of Commons record from Parliament's own sites: MPs, recorded
  divisions with per-party breakdowns, bills and their status, and
  speeches from the last 8 sitting days. Slow lists are cached and detail
  fetches are capped per call.

Rule of thumb for a new source: mirror it only when the publisher has no
query API, or when answering needs joins across its raw rows. Otherwise
read it live.

---

## Storage layers (the contracts between stages)

The storage layer is the public interface between stages. A stage may
be reimplemented entirely as long as its outputs in this layer remain
backward-compatible. Contracts for future stages are listed because
they constrain how earlier stages must shape their output.

| Layer | Owner | Contract |
| -- | -- | -- |
| `gs://maplequery-raw/raw/...` | Ingest | Immutable raw source bytes. Path scheme is the public contract. |
| `gs://maplequery-raw/quarantine/...` | Ingest | Files that failed safety checks; 30-day TTL. |
| `gs://maplequery-raw/sandbox/...` | (any) | Ad-hoc experiments; 7-day TTL. Never read by production code. |
| `bq.raw.documents` | Extract (warehouse-load) | One row per ingested file, keyed on `document_id` = sha256(source_url ‖ checksum). |
| `bq.raw.rows` | Extract (warehouse-load) | One row per CSV body row: `(document_id, row_index, row JSON)`, clustered by `document_id`, ~200 GB. Header names become JSON keys; every value is a string. |
| `bq.raw.column_index` | Extract (warehouse-load) | `(col_name, file_count, document_ids)` over `raw.rows`. |
| `bq.semantic.datasets` / `bq.semantic.columns` | Enrich (semantic-enrich) | Descriptions + 1536-dim embeddings per package / column; vector search for the agent. |
| `bq.facts.*` | Facts (`services/facts-load`) | `grants`, `contracts`, `travel`, `hospitality`: every publisher column typed, plus `fiscal_year`, a normalised name key and `is_latest_amendment`; `load_manifest` (one row per table per run, with publisher vs loaded counts). Replaced whole per table in one transaction; a quarantined load leaves the previous snapshot live. Schemas `infra/terraform/schemas/facts_*.json`. |
| `bq.semantic.statcan_cubes` | Facts (`scripts/build_statcan_index.py`) | One embedding per StatCan table title for `search_statcan_tables` (keywords + meaning). Rebuilt whole by an operator. |
| `bq.curated.*` | Normalize (M3, `services/curate`) | `people`, `person_names`, `person_terms`, `person_contributions`; schemas `infra/terraform/schemas/curated_*.json`; snapshot-MERGE per table. Also `politicians`, `politician_names`, `office_terms`, `politician_records` (every row has a government `source_url`) and `source_coverage` (status per leader x category x source: ingested / stale / error / not_published / blocked / pending). See [people spine](docs/design/people-spine.md), [politician profiles](docs/design/politician-profiles.md). |
| `gs://maplequery-raw/politicians/<source_key>/<sha256>` | Normalize (`curate politicians`) | Content-addressed copies of every file a profile record was read from (`politician_records.source_file_sha256`). |
