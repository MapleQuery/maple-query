# facts-load

Nightly, whole-table mirror of the four federal proactive-disclosure
tables into typed BigQuery tables, so the agent can give **exact** totals
instead of sums over the first 1,000 rows the live DataStore returns.

Code: `services/facts-load` (read its `AGENTS.md`). Infra:
`infra/terraform/facts.tf`, created by `infra/scripts/apply_stream_b.sh`.
Agent side: `query_federal_spending` (`services/semantic-enrich/src/semantic_enrich/core/facts_tools.py`).

## Why mirror these four

open.canada.ca's DataStore returns at most 1,000 rows a page (~1–10 s
each) and has no server-side SQL, so a live aggregate over grants (1.38M
rows) or contracts (1.34M) can only ever read a fraction. The publisher
rebuilds a complete bulk CSV of each table every night; we load that.
Everything else (StatCan, Parliament, the CKAN long tail) stays live.

| `facts.` table | Publisher resource | Rows (2026-12-16) | Value column | Name key |
| -- | -- | -- | -- | -- |
| `grants` | Grants and Contributions `1d15a62f…` | 1,383,383 | `agreement_value` (sum `WHERE is_latest_amendment`) | `recipient_key` |
| `contracts` | Contracts over $10,000 `fac950c0…` | 1,336,159 | `contract_value` (awarded, incl. amendments; sum `WHERE is_latest_amendment`) | `vendor_key` |
| `travel` | Travel Expenses `8282db2a…` | 158,843 | `total` (+ airfare, lodging, meals…) | `name_key` |
| `hospitality` | Hospitality Expenses `7b301f1a…` | 68,951 | `total` | `name_key` |

Every table keeps every publisher column (typed: `DATE`, `NUMERIC`,
`INT64`, else `STRING`) plus:

- `fiscal_year` — federal, April–March, `2024-25`, from the record's start/contract date.
- `recipient_key` / `vendor_key` / `name_key` — deterministic normalised names
  (`org_key`, `person_key` in `core/normalize.py`): "MCKINSEY & CO Canada",
  "McKinsey and Company Canada Inc." → `MCKINSEY AND COMPANY CANADA`;
  "Carney, Right Honourable Mark" → `MARK CARNEY`. Never fuzzy.
- `is_latest_amendment` (grants, contracts) — the newest row per agreement
  (`owner_org, ref_number`) or contract (`owner_org, procurement_id, vendor_key`).
  Amendment rows repeat the full value; summing all of them double counts.
- `_row_number`, `_run_id`, `_parse_errors` — provenance; a value that
  won't type is NULL with its original text in `_parse_errors`.
- Dates outside 1950–2100 (placeholders such as `1900-01-01`,
  `9999-12-31`), and a fiscal-year date more than 2 years after the load,
  are NULL the same way, so they never reach a date range, a fiscal-year
  bucket or a Coverage period. `query_federal_spending` counts matching
  rows with no usable date into totals, labels their group `unknown date`,
  and says how many in Coverage.

## One run

For each table (`facts-load run [--table …]`):

1. Read the resource's `last_modified` and the DataStore row total.
2. Stream the bulk CSV into `gs://maplequery-facts/source/<table>/<day>/<run>.csv` (sha256 as it goes).
3. If the sha256 equals the live snapshot's: write a `unchanged` manifest row, stop.
4. Check the header against `infra/terraform/schemas/facts_<table>.json`; type every row into gzipped NDJSON shards; `bq load` them into `facts_staging.<table>_<run>`.
5. **Reconcile:** loaded rows must equal the DataStore total read before the download or after the load. Otherwise `quarantined` (`row_count_mismatch`, `header_mismatch`, `load_count_mismatch`) and the previous snapshot stays live.
6. Swap in one BigQuery transaction: `DELETE` the table, `INSERT` from staging (computing `is_latest_amendment`), `INSERT` the `live` manifest row.

Any other error records a `failed` manifest row and fails the job.
Running twice is safe: an unchanged file is a no-op, a changed one
replaces the whole table.

`facts.load_manifest` has one row per table per run (status, reason,
publisher vs loaded rows, `source_last_modified`, period range). The agent
reads it for each result's Coverage: `as_of` is the live snapshot's
publisher date, and a later quarantine or failure is disclosed in the note.

## Schedule and infra

| Resource | Name |
| -- | -- |
| Cloud Run Job (northamerica-northeast1, 2 CPU / 4 GiB, 3 h timeout) | `facts-load` |
| Cloud Scheduler | `facts-load-nightly`, 06:00 America/Toronto, POST jobs:run as `sa-facts-scheduler` |
| Service accounts | `sa-facts-load` (writes `facts`, `facts_staging`, bucket), `sa-facts-scheduler` (run.invoker on the job) |
| BigQuery | `facts` (tables above + `load_manifest`; agent has dataViewer), `facts_staging` (3-day table expiry) |
| GCS | `gs://maplequery-facts` (14-day delete) |
| Artifact Registry | `northamerica-northeast1-docker.pkg.dev/maplequery/facts-load` |

Terraform has no state for this project, so `facts.tf` is the declaration
(`terraform validate` / `terraform test` in CI terms) and
`infra/scripts/apply_stream_b.sh` creates what is missing; run it with
`--build` to build an image from HEAD and point the job at it. Don't run
`terraform apply`.

A full run takes about 10 minutes (grants and contracts are the bulk).
Query cost: the swap scans each table once (~6 GB total, every query capped at 20 GB).

## Operating

```
infra/scripts/apply_stream_b.sh --build                       # deploy code changes
gcloud run jobs execute facts-load --region=northamerica-northeast1 --project=maplequery
gcloud run jobs execute facts-load --region=northamerica-northeast1 --project=maplequery --args=run,--table,travel
gcloud run jobs execute facts-load --region=northamerica-northeast1 --project=maplequery --args=run,--force   # after a transform change
bq query --use_legacy_sql=false --location=northamerica-northeast1 --maximum_bytes_billed=1000000000 \
  'SELECT table_name, status, reason, loaded_rows, publisher_rows_before, finished_at
   FROM maplequery.facts.load_manifest ORDER BY finished_at DESC LIMIT 20'
```

A `quarantined` row is not an outage: answers keep using the previous
snapshot and say its as-of date. Repeated `row_count_mismatch` means the
bulk CSV and the DataStore disagree at the publisher; check both counts
before changing anything.

## StatCan title index (same stream)

`semantic.statcan_cubes` holds a text-embedding-3-small vector per StatCan
table title, used by `search_statcan_tables` (keywords and meaning fused by
reciprocal rank). Rebuild when StatCan adds tables:
`cd services/semantic-enrich && uv run python scripts/build_statcan_index.py`
(~$0.003). New tables are still found by keywords until then.
