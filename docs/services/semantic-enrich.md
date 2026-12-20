# services/semantic-enrich

A Python package + Typer CLI. **It is also the agent**: the best-effort
turn pipeline, its tools and prompts, and the live-source clients, served
by [agent-service](agent-service.md). Agent readers start at
"Turn pipeline v2: best effort" below; the evaluation workflow is in
[EVAL.md](../EVAL.md).

The enrichment side has two responsibilities:

1. **Library (4.3).** Two functions the pipeline imports directly:
   - `core.generate.generate_json` — guided JSON generation backed by `outlines` + `transformers`. Returns a parsed dict that conforms to the supplied pydantic schema or JSON Schema.
   - `clients.openai.RealOpenAIClient.embed` — batch encoding via OpenAI text-embedding-3-small. Returns 1536-dim vectors. (Pre-4.7 the pipeline used `core.embed.embed_batch` against a local Qwen model; the local path is dead code kept in-tree for one clean re-enrichment cycle before removal.)

2. **Datasets pipeline (4.4 + 4.7).** Four CLI subcommands that materialise one row per CKAN package into `semantic.datasets`. Post-4.7, only `datasets-generate` needs the GPU box:
   - `datasets-extract` (laptop) — reads `raw.documents` + `raw.rows`, writes `stage/<run_id>/inputs/*.jsonl`.
   - `datasets-generate` (GPU box) — reads inputs, calls `generate_json`, writes `stage/<run_id>/datasets/*.jsonl` with `embedding=null`.
   - `datasets-embed` (laptop, post-4.7) — reads datasets, calls OpenAI text-embedding-3-small, atomically rewrites each JSONL with `embedding` populated.
   - `datasets-load` (laptop) — coalesces the JSONL, `bq load`s into a session-scoped staging table, MERGEs into `semantic.datasets`.

3. **Columns pipeline (4.5).** Four more CLI subcommands that materialise one row per `(package_id, column_name)` into `semantic.columns`. Same machine split, same `stage/<run_id>/` contract; reads `semantic.datasets.summary` for cross-pass context.
   - `columns-extract` (laptop) — reads `raw.documents`, `raw.rows`, and `semantic.datasets`, writes `stage/<run_id>/column_inputs/*.jsonl`. One file per package; per-package fan-out at `extract_concurrency=16` workers means a ~3,693-package backfill completes in ~10-20 minutes rather than ~hours.
   - `columns-generate` (GPU box) — reads column_inputs, chunks each package into ≤100-column batches, calls `generate_json_list` once per chunk, validates the 1:1 column-name mapping invariant per chunk and per package, writes `stage/<run_id>/columns/*.jsonl`.
   - `columns-embed` (laptop, post-4.7) — reads columns, embeds the `description` field via OpenAI text-embedding-3-small. Same loop as `datasets-embed`; `embedding_pass._embed_files` is parameterised on artifact + row type.
   - `columns-load` (laptop) — coalesces the JSONL, validates pre-load, `bq load`s into a session-scoped staging table, MERGEs into `semantic.columns` on `(package_id, column_name)`. Failure markers and embedding-null rows are filtered out at coalesce time.

The on-disk `stage/<run_id>/` dir is the only contract between the two machines — `rsync` (or `scp -r`) moves it. The GPU box never speaks to `googleapis.com`.

## Models

| Pass       | Model                              | Where                                | Output                    |
| ---------- | ---------------------------------- | ------------------------------------ | ------------------------- |
| Generation | `Qwen/Qwen2.5-14B-Instruct`        | GPU box (HF, `bfloat16`)             | constrained-JSON dict     |
| Embedding  | `openai:text-embedding-3-small`    | Laptop (OpenAI API, post-4.7)        | 1536-dim vector           |

If a card can't hold 14B-bf16, swap to `Qwen/Qwen2.5-7B-Instruct` via `WHENRICH_GENERATION_MODEL` — the `generate_json` signature is identical.

## Configuration

| Env var                            | Default                       | Purpose                                                  |
| ---------------------------------- | ----------------------------- | -------------------------------------------------------- |
| `WHENRICH_GENERATION_MODEL`        | `Qwen/Qwen2.5-14B-Instruct`   | HF repo for generation                                   |
| `WHENRICH_EMBEDDING_MODEL`         | `Qwen/Qwen3-Embedding-0.6B`   | HF repo for embedding                                    |
| `WHENRICH_DEVICE`                  | `cuda`                        | torch device string                                      |
| `WHENRICH_HF_CACHE_DIR`            | (HF default)                  | Optional cache override                                  |
| `WHENRICH_GCP_PROJECT_ID`          | (or `GCP_PROJECT_ID`)         | Required for `datasets-extract` / `datasets-load`        |
| `WHENRICH_GENERATION_MAX_TOKENS`   | `800`                         | Per-call max-new-tokens for constrained JSON             |
| `WHENRICH_GENERATION_TEMPERATURE`  | `0.0`                         | Greedy by default (deterministic)                        |
| `WHENRICH_GENERATION_DTYPE`        | `bfloat16`                    | Torch dtype string                                       |
| `WHENRICH_EMBEDDING_DIM`           | `1024`                        | Legacy (pre-4.7) local-Qwen dim knob                     |
| `WHENRICH_EMBEDDING_BATCH_SIZE`    | `64`                          | Legacy (pre-4.7) local-Qwen batch size                   |
| `WHENRICH_OPENAI_API_KEY`          | (or `OPENAI_API_KEY`)         | Required for `*-embed` and `*-reembed`                   |
| `WHENRICH_OPENAI_EMBEDDING_MODEL`  | `text-embedding-3-small`      | OpenAI embedding model id                                |
| `WHENRICH_OPENAI_EMBEDDING_DIM`    | `1536`                        | Sanity-check knob asserted per-vector                    |
| `WHENRICH_OPENAI_EMBEDDING_BATCH_SIZE` | `128`                     | Batch size sent to OpenAI                                |
| `WHENRICH_OPENAI_REQUEST_TIMEOUT_S` | `30.0`                       | Per-request timeout                                      |
| `WHENRICH_OPENAI_MAX_RETRIES`      | `3`                           | Tenacity retries on rate-limit + 5xx                     |
| `WHENRICH_SAMPLE_ROWS_PER_PACKAGE` | `10`                          | Sample-row count fed to the prompt                       |
| `WHENRICH_SAMPLE_COLUMN_CAP`       | `40`                          | Column-name list cap (prompt-bounding)                   |
| `WHENRICH_FLUSH_EVERY_N_PACKAGES`  | `500`                         | Stage flush cadence                                      |
| `WHENRICH_STAGING_DIR`             | `services/semantic-enrich/stage` | Where the per-`<run_id>` JSONLs live                  |
| `WHENRICH_RUN_ID`                  | new UUID per process          | Override with `--run-id` to resume                       |
| `WHENRICH_EXTRACT_CONCURRENCY`     | `16`                          | Per-package BQ fan-out for `*-extract`                   |
| `WHENRICH_COLUMN_CHUNK_SIZE`       | `100`                         | Columns per `generate_json_list` call (4.5)              |
| `WHENRICH_COLUMN_CHUNK_MAX_CHUNKS_PER_PACKAGE` | `20`              | Wide-package safety belt (4.5)                           |
| `WHENRICH_COLUMN_SAMPLE_VALUES_CAP` | `10`                         | Per-column sample-value cap (4.5)                        |
| `WHENRICH_COLUMN_NAME_ALLOWLIST_RE` | (see settings.py)            | Column-name allowlist regex (4.5)                        |
| `WHENRICH_COLUMN_CHUNK_RETRY_TEMPERATURE` | `0.2`                  | Temperature for the single retry on chunk invariant violation (4.5) |
| `WHENRICH_BQ_COLUMNS_TABLE`        | `columns`                     | Target table name in `semantic.*`                        |
| `WHENRICH_OPENAI_GENERATION_MODEL` | `gpt-4o`                      | OpenAI model for SQL generation (4.6 harness)            |
| `WHENRICH_OPENAI_GENERATION_TEMPERATURE` | `0.0`                   | Determinism for the prompt-iteration loop                |
| `WHENRICH_OPENAI_GENERATION_MAX_TOKENS` | `1024`                   | Per-call max-tokens for SQL generation                   |
| `WHENRICH_EVAL_K_PACKAGES`         | `5`                           | Top-k for package `VECTOR_SEARCH`                        |
| `WHENRICH_EVAL_K_COLUMNS`          | `15`                          | Top-k for column `VECTOR_SEARCH` (scoped)                |
| `WHENRICH_EVAL_MAX_BYTES_BILLED`   | `53687091200` (50 GB)         | Dry-run cost cap for the SQL guard                       |
| `WHENRICH_EVAL_QUERY_TIMEOUT_MS`   | `30000`                       | Execution timeout                                        |
| `WHENRICH_EVAL_ROW_LIMIT`          | `100`                         | Hard `LIMIT` enforced by the guard                       |

`WHENRICH_DEV=1` swaps the structlog JSON renderer for the console renderer so local runs are readable.

The agent's knobs (`WHENRICH_AGENT_*`: models, time and cost limits, guard, warehouse-tools flag) are in `config/settings.py`; the main ones are listed under "Turn pipeline v2" below. `WHENRICH_OPENAI_GENERATION_MODEL` (`gpt-4o`) above is only the 4.6 retrieval harness, not the agent.

## First-time setup on the GPU box

The GPU box has anaconda only (no `uv`, and the operator can't install one), so the canonical setup is conda:

```sh
cd services/semantic-enrich
conda create -n semantic-enrich python=3.12 -y
conda activate semantic-enrich
pip install -e '.[dev]'
```

On the laptop (which has `uv`), the alternative is:

```sh
cd services/semantic-enrich
uv venv --python 3.12 .venv && source .venv/bin/activate
uv pip install -e '.[dev]'
```

Pre-pull both models to the local HF cache (~30 GB):

```sh
huggingface-cli download Qwen/Qwen2.5-14B-Instruct
huggingface-cli download Qwen/Qwen3-Embedding-0.6B
```

Pin the GPU. The reference box has two cards with different CUDA capability levels — torch's default device selection can pick the wrong one:

```sh
export CUDA_DEVICE_ORDER=PCI_BUS_ID
export CUDA_VISIBLE_DEVICES=0   # or 1, depending on which card
```

Smoke-test (with the `semantic-enrich` conda env active), locking the resolved package versions and HF commit SHAs into `MODELS.lock`:

```sh
semantic-enrich smoke-test --write-lock
```

Exit codes:
- `0` — both passes succeeded.
- `2` — a precondition failed (model load error, schema violation, dimension or L2-norm drift).
- `1` — unexpected internal error.

Commit `MODELS.lock` from the GPU box after the first successful run so future runs reproduce against the same versions.

## Memory budget

Sequential, not co-resident:

- Generation peak: ~28 GB (14B-bf16 weights) + ~10 GB (KV cache + CUDA workspace + activations) ≈ 38 GB.
- Embedding peak: ~2 GB (0.6B-fp16 + small KV).

Fits on a 48 GB A6000. Fits on a 24 GB card with `WHENRICH_GENERATION_MODEL=Qwen/Qwen2.5-7B-Instruct`.

## Datasets pipeline — operator runbook

A two-machine flow. The laptop holds ADC and talks to BigQuery; the GPU box holds the weights and never reaches `googleapis.com`. `rsync` ferries `stage/<run_id>/` between them.

### Prereqs

- 4.1 done: `raw.documents.package_id` REQUIRED + populated.
- 4.2 done: `semantic.datasets` table exists with the schema in `infra/terraform/schemas/semantic_datasets.json`.
- 4.3 done: GPU box has the venv installed, `smoke-test --write-lock` passed, `MODELS.lock` committed.
- Laptop has ADC (`gcloud auth application-default login`) and exports `WHENRICH_GCP_PROJECT_ID` in the shell that runs `datasets-extract` / `datasets-load`.

Laptop sections use `uv run`; GPU-box sections call the `semantic-enrich` console script directly with the `semantic-enrich` conda env active.

### Smoke ladder

```sh
# (laptop)
uv run semantic-enrich datasets-extract --run-id smoke-1 --limit-packages 1
rsync -av services/semantic-enrich/stage/smoke-1/ \
  gpu-box:.../services/semantic-enrich/stage/smoke-1/

# (GPU box — `conda activate semantic-enrich` first)
semantic-enrich datasets-generate --run-id smoke-1
semantic-enrich datasets-embed   --run-id smoke-1
rsync -av gpu-box:.../services/semantic-enrich/stage/smoke-1/ \
  services/semantic-enrich/stage/smoke-1/

# (laptop)
uv run semantic-enrich datasets-load --run-id smoke-1
bq query --use_legacy_sql=false \
  "SELECT * FROM \`<proj>.semantic.datasets\`
   WHERE generated_at > TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR)"

# Repeat with --limit-packages 10, then 100. Human-review each step.
```

### Full backfill

```sh
RUN_ID="m3-datasets-$(date +%Y-%m-%d)"
# (laptop)
uv run semantic-enrich datasets-extract --run-id "$RUN_ID"
rsync -av services/semantic-enrich/stage/"$RUN_ID"/ \
  gpu-box:.../services/semantic-enrich/stage/"$RUN_ID"/

# (GPU box — `conda activate semantic-enrich` first) — ~2-3 hours for ~3,693 packages
semantic-enrich datasets-generate --run-id "$RUN_ID"
semantic-enrich datasets-embed   --run-id "$RUN_ID"
rsync -av gpu-box:.../services/semantic-enrich/stage/"$RUN_ID"/ \
  services/semantic-enrich/stage/"$RUN_ID"/

# (laptop)
uv run semantic-enrich datasets-load --run-id "$RUN_ID"
```

### Recovery

Every subcommand is resumable by re-running with the same `--run-id`:

- `datasets-extract` re-skips packages already in `stage/<run_id>/inputs/`.
- `datasets-generate` re-skips packages already in `stage/<run_id>/datasets/`.
- `datasets-embed` re-skips rows with non-null `embedding`.
- `datasets-load` is idempotent — the MERGE's `s.generated_at > t.generated_at` guard makes a second load against the same stage a no-op.

If a stage dir is corrupted: delete `stage/<RUN_ID>/<artifact>/` for the affected artifact and re-run from the upstream step.

### Fallback (all-on-GPU-box)

If the operator prefers to skip the rsync dance and the GPU box can reach `googleapis.com`, copy `~/.config/gcloud/application_default_credentials.json` to the GPU box and `export GOOGLE_APPLICATION_CREDENTIALS=/path/to/copied/adc.json`. With ADC in place, all four subcommands can run on the GPU box. The laptop-broker model is canonical because the refresh token is personal and 7-day-expiring, and most lab/GPU boxes are firewalled from `googleapis.com`.

## Columns pipeline — operator runbook

Same two-machine flow as the datasets pipeline, on a separate `--run-id`. Run the datasets pipeline first so `semantic.datasets.summary` is populated — the columns prompt picks it up automatically via `columns-extract`. If you run columns before datasets, the prompt falls back to raw-side context only (logged as `package_summary_unavailable`) and column descriptions are strictly weaker; the canonical order below makes the cross-pass lookup hit.

### Prereqs

- 4.1–4.4 done (laptop has ADC + `WHENRICH_GCP_PROJECT_ID`; GPU box has the venv + `MODELS.lock`).
- `semantic.datasets` populated end-to-end (i.e. you've completed the datasets-pipeline runbook above).

### Smoke ladder

```sh
# (laptop) — pick one package id that the datasets pipeline has already loaded
PKG=<some package id>
uv run semantic-enrich columns-extract --run-id smoke-cols-1 --limit-package-ids "$PKG"
rsync -av services/semantic-enrich/stage/smoke-cols-1/ \
  gpu-box:.../services/semantic-enrich/stage/smoke-cols-1/

# (GPU box — `conda activate semantic-enrich` first)
semantic-enrich columns-generate --run-id smoke-cols-1
semantic-enrich columns-embed    --run-id smoke-cols-1
rsync -av gpu-box:.../services/semantic-enrich/stage/smoke-cols-1/ \
  services/semantic-enrich/stage/smoke-cols-1/

# (laptop)
uv run semantic-enrich columns-load --run-id smoke-cols-1
bq query --use_legacy_sql=false \
  "SELECT package_id, column_name, semantic_type, description
   FROM \`<proj>.semantic.columns\`
   WHERE package_id = '$PKG'
   ORDER BY column_name"

# Repeat with --limit-packages 10, then 100, with distinct --run-id values.
# Human-review each rung — verify descriptions read coherently and
# semantic_type values aren't all defaulting to "text".
```

### Full backfill

```sh
RUN_ID="m3-columns-$(date +%Y-%m-%d)"
# (laptop) — ~10-20 min for ~3,693 packages at 16-way fan-out
uv run semantic-enrich columns-extract --run-id "$RUN_ID"
rsync -av services/semantic-enrich/stage/"$RUN_ID"/ \
  gpu-box:.../services/semantic-enrich/stage/"$RUN_ID"/

# (GPU box — `conda activate semantic-enrich` first) — ~2-3 hours
# for ~3,693 packages × ~1.5 median chunks × ~30 s/chunk; wide
# packages (the 1,383-column outlier) take ~7 min each.
semantic-enrich columns-generate --run-id "$RUN_ID"
semantic-enrich columns-embed    --run-id "$RUN_ID"
rsync -av gpu-box:.../services/semantic-enrich/stage/"$RUN_ID"/ \
  services/semantic-enrich/stage/"$RUN_ID"/
# ~900 MB pull. ~30 seconds on a residential uplink.

# (laptop) — one bq load + one MERGE. Seconds to a few minutes.
uv run semantic-enrich columns-load --run-id "$RUN_ID"
```

### Validation queries

```sh
PROJ=<your project>
# Row count in the 100K-200K band (parent expects ~150K).
bq query --use_legacy_sql=false \
  "SELECT COUNT(*) FROM \`$PROJ.semantic.columns\`"
# All embeddings 1024-dim.
bq query --use_legacy_sql=false \
  "SELECT COUNT(*) FROM \`$PROJ.semantic.columns\`
   WHERE ARRAY_LENGTH(embedding) != 1024"
# All descriptions present + ≥20 chars.
bq query --use_legacy_sql=false \
  "SELECT COUNT(*) FROM \`$PROJ.semantic.columns\`
   WHERE description IS NULL OR LENGTH(description) < 20"
# Every dataset row has at least one column row.
bq query --use_legacy_sql=false \
  "SELECT d.package_id FROM \`$PROJ.semantic.datasets\` d
   LEFT JOIN (SELECT package_id, COUNT(*) AS n
              FROM \`$PROJ.semantic.columns\` GROUP BY package_id) c
   USING (package_id)
   WHERE c.n IS NULL OR c.n = 0"
```

### Recovery

Each subcommand is resumable with the same `--run-id`:

- `columns-extract` re-skips packages already in `stage/<run_id>/column_inputs/`.
- `columns-generate` re-skips packages already in `stage/<run_id>/columns/` — including failure-marker packages (so a re-run doesn't reprocess a known-bad package without operator intervention; delete the failure marker line to retry).
- `columns-embed` re-skips rows with non-null `embedding`.
- `columns-load` is idempotent via the MERGE's `s.generated_at > t.generated_at` guard.

### Disk hygiene

The `columns/*.jsonl` for the full backfill is ~900 MB (150K rows × ~6 KB/row with embeddings as JSON). After acceptance, archive:

```sh
tar -czf "$RUN_ID-stage.tar.gz" services/semantic-enrich/stage/"$RUN_ID"/
```

## Reembed runbook (4.7 — one-off OpenAI swap)

Overwrites `semantic.datasets.embedding` and `semantic.columns.embedding` with OpenAI text-embedding-3-small vectors (1536-dim). Source text (`summary`, `description`) is not touched.

Runs entirely on the laptop — no GPU box, no rsync, no `stage/*.jsonl` on disk. Estimated cost for the full corpus: **~$0.34**. Estimated wall clock: datasets < 5 min, columns < 30 min.

### Prereqs

- Laptop has ADC (`gcloud auth application-default login`) and exports `WHENRICH_GCP_PROJECT_ID` (or `GCP_PROJECT_ID`).
- `OPENAI_API_KEY` (or `WHENRICH_OPENAI_API_KEY`) is set.
- `semantic.datasets` and `semantic.columns` already populated (i.e. the 4.4 + 4.5 backfills ran with the old Qwen vectors).

### Fast path — one command

```sh
cd services/semantic-enrich
# dry-run: previews row counts, prints one would_have_reembedded event
# per row, calls no OpenAI, writes no MERGE. Sanity-check first.
scripts/reembed.sh --dry-run

# real run: datasets first, then columns.
scripts/reembed.sh
```

Flags:
- `--dry-run` — skip OpenAI + MERGE.
- `--datasets-only` / `--columns-only` — run one of the two passes.

### Direct CLI (if you want the granular knobs)

```sh
cd services/semantic-enrich
RUN_ID="reembed-$(date +%Y-%m-%d)"

uv run semantic-enrich datasets-reembed --run-id "$RUN_ID"
uv run semantic-enrich columns-reembed  --run-id "$RUN_ID"
```

### Verify

After both reembeds complete, every `embedding` array should be 1536-dim:

```sh
PROJ=<your project>
bq query --use_legacy_sql=false \
  "SELECT COUNT(*) AS n_wrong FROM \`$PROJ.semantic.datasets\`
   WHERE ARRAY_LENGTH(embedding) != 1536"
bq query --use_legacy_sql=false \
  "SELECT COUNT(*) AS n_wrong FROM \`$PROJ.semantic.columns\`
   WHERE ARRAY_LENGTH(embedding) != 1536"
```

Both queries should return `n_wrong = 0`.

### Recovery

- Idempotent: the runners can be run twice — the second run rewrites the same rows to the same vectors (OpenAI embeddings are deterministic).
- A crash before the MERGE leaves the target table untouched. The staging table auto-expires in 24 h.
- To roll back to Qwen vectors, rerun the pre-4.7 datasets-embed + columns-embed pipeline on the GPU box. Same operation, opposite direction.

## Representative picker + backfill runbook

Each package's enrichment (sample rows, column extraction) reads one *representative* resource: the median-row-count CSV, lexicographic `document_id` tiebreak. Resources whose headers are **dictionary-shaped** — ≤8 columns with ≥60% of names drawn from a schema-description vocabulary (`column_name`, `data_type`, `description`, …) — are demoted out of the pool first, so a package that publishes a data CSV plus a schema/dictionary CSV enriches from the data, not the metadata. If *every* resource is dictionary-shaped the full pool is restored (a dictionary-only package still gets a representative for browseability). Every pick emits a `representative_picked` event with `dictionary_candidates` and the chosen doc.

The chosen `representative_document_id` is persisted on `semantic.datasets` (threaded extract → generate → load), along with `title` — the representative resource's `raw.documents.title`, falling back to the first non-null resource title, NULL when no resource has one (the web UI then falls back to `package_id`; no title is ever invented). For rows enriched before the columns existed, or after a picker behaviour change:

```sh
cd services/semantic-enrich

# Dry-run first: logs one representative_picked per package and a
# representative_pick_changed event for each package whose stored
# choice differs. That change list is the re-enrichment scope.
uv run semantic-enrich datasets-backfill-representative --dry-run

# Real run: stages picks and MERGEs representative_document_id +
# title only. generated_at is untouched (it is the always-newer-wins
# clock for datasets-load; a picker-only backfill must not advance it).
uv run semantic-enrich datasets-backfill-representative
```

Laptop-only, no GPU. Idempotent — re-running merges the same picks. Packages that swap representatives still carry `semantic.columns` rows extracted from the old file; re-run the columns pipeline scoped to those package ids (`--limit-package-ids`) to refresh them.

## Retrieval-validation harness — operator runbook

The `semantic-enrich eval` subcommand grades the semantic layer end-to-end against a committed 20-question fixture: embed the NL question, run `VECTOR_SEARCH` over `semantic.datasets` and `semantic.columns`, ask `gpt-4o` to emit one SQL statement via Structured Outputs, dry-run-validate the SQL under hard guardrails, execute it, and score the result. Laptop-side; no GPU box dependency.

### Prereqs

- `semantic.datasets` and `semantic.columns` populated end-to-end.
- Both tables re-embedded via `datasets-reembed` / `columns-reembed` so `ARRAY_LENGTH(embedding) = 1536`. The runner refuses to proceed against a stale 1024-dim warehouse.
- `WHENRICH_GCP_PROJECT_ID` (or `GCP_PROJECT_ID`) exported.
- `WHENRICH_OPENAI_API_KEY` (or `OPENAI_API_KEY`) exported.

### Loop

```sh
# Prompt-iteration loop (no BQ execution, just retrieval + SQL gen + dry-run).
uv run semantic-enrich eval --no-execute

# One question end-to-end.
uv run semantic-enrich eval --question-ids q01

# Full run with a relaxed cost cap for a deep-dive.
uv run semantic-enrich eval --max-bytes-billed 214748364800   # 200 GB

# Harness self-test — zero OpenAI / BQ calls; verifies the fixture parses,
# the prompt template renders under StrictUndefined, and the report writer
# lands its output files.
uv run semantic-enrich eval --dry-run
```

Full 20-question runs complete in under 90 s on the laptop against warm BQ slots; expect ~\$0.15 in gpt-4o + embedding cost per full run.

### Fixture

Committed at `services/semantic-enrich/eval/questions.yaml`. 20 hand-curated questions across `housing`, `taxes`, `fisheries`, `immigration`, `census`, `environment`, `methodology`, `multi_domain`. `expected_packages` UUIDs are populated by the operator against CKAN search + `raw.documents` — the first pass leaves them empty (contributes 1.0 to per-question recall, documented in the report header). Grow the fixture in `+10` increments as a `v2 fixture` file after M3 ships, not by mutating this one.

### Prompt template

`services/semantic-enrich/eval/prompts/sql_generation.j2`. The load-bearing artefact of the harness. Rendered under `StrictUndefined` (a missing variable raises rather than emitting literal `None`). Edit and re-run; the `prompt_template_hash` in the summary confirms two runs used the same prompt.

### Retrieval stages

Retrieval is three-stage: `VECTOR_SEARCH` over `semantic.datasets` → scoped `VECTOR_SEARCH` over `semantic.columns` → a plain `SELECT` from `raw.documents` filtered to `load_status = 'loaded'` and scoped to the candidate packages. The document stage exists so the harness can inline resolved `document_id`s as literals in the SQL-gen prompt. `raw.rows` is clustered by `document_id` and only a literal `WHERE document_id IN ('…', '…')` shape is plan-time-prunable — a subquery IN (even against `raw.documents`) forces the full ~200 GB clustered scan. The `sql_no_document_id_filter` guard rule enforces this at rejection time; it fires if the model regresses to a subquery-IN or a join through `raw.documents`.

### Reports

Written to `services/semantic-enrich/eval/reports/<run_id>.{json,md}`. JSON is machine-diffable; Markdown is the operator's reading surface. The directory is `.gitignore`d by default; commit a specific acceptance report via `git add -f`.

Each question grades into exactly one terminal state:
- `answered` — SQL executed, returned rows (for `must_return_rows=true`).
- `no_rows` — SQL executed, empty result.
- `sql_invalid` — guard rejected (parse, SELECT-only, identifier whitelist, multi-statement, missing literal `document_id` IN-filter on `raw.rows`).
- `sql_too_expensive` — guard rejected on cost cap.
- `sql_timed_out` — execution exceeded 30 s.
- `retrieval_miss` — zero `VECTOR_SEARCH` hits.
- `sql_not_generated` — Structured Outputs violation despite strict mode (vendor regression).
- `execution_error` — BQ runtime error.

### Recovery

Every question grade is appended to `<run_id>.partial.jsonl` before the next question starts. A mid-run crash leaves the partial file for review; the final JSON + MD are written only on clean completion. Re-run against the same warehouse; determinism (temperature 0.0, BQ query cache on, sequential order) yields byte-identical per-question grades modulo `run_id` and timestamps.

### Agent-mode baseline capture

Predates the best-effort pipeline: the fixture's `expected.triage` labels
and the `guided_recovery` block describe the deleted triage / surrender
behaviour. Kept for the retrieval harness; not an agent acceptance check.

`eval --agent-mode` replays a labeled question fixture through the live agent loop instead of the retrieval harness — one fresh single-turn conversation per question, tracing on when configured:

```sh
# Full baseline capture (writes eval/reports/agent-traces-<run_id>.json).
uv run semantic-enrich eval --agent-mode --questions eval/questions-agent-traces.yaml

# Pin the output name for a committed baseline.
uv run semantic-enrich eval --agent-mode --questions eval/questions-agent-traces.yaml \
  --output eval/reports/agent-traces-baseline-v1.json

# Self-test without OpenAI/BQ (canned client, no network). --questions is
# required here too — the default fixture is the retrieval harness's.
uv run semantic-enrich eval --agent-mode --dry-run --limit 3 \
  --questions eval/questions-agent-traces.yaml --output /tmp/agent-dry.json

# Same capture through the v2 pipeline (see "Turn pipeline v2"); the
# report's loop_impl field records which loop produced it.
uv run semantic-enrich eval --agent-mode --loop-impl v2 \
  --questions eval/questions-agent-traces.yaml \
  --output eval/reports/agent-traces-baseline-v2.json
```

The fixture (`eval/questions-agent-traces.yaml`) is derived from real agent traffic: every entry carries the verbatim user question, `expected.triage` (`in_scope | off_scope | meta | clarify`) and `expected.outcome` (`answered | no_data | deflected | clarify`) labels, optional `packages_any_of` / `must_caveat`, and an `observed_v1` record of what the loop actually did in the source traces. The report records terminal state, final message, tool-call count, dollars, and per-call token series per question — no automatic grading; it is the denominator for before/after comparisons of loop changes. This is a manual, occasional capture (14 questions, well under $1) — do not schedule repeated runs.

The report's `guided_recovery` block summarises the surrender population: how many turns recorded `no_data`, how many of those listed at least one package, how many had at least one search come back `retrieval_quality: "ok"`, and `exploitable_rate` — the fraction satisfying both, i.e. how often a surrender has anything worth offering the user beyond the honest "I don't have this". `search_queries` records the verbatim model-authored query per turn. Both are read from the `turn_record` event, so the block is empty under the v1 loop. Committed baseline: `eval/reports/guided-recovery-baseline.json`.

## Agent span tracing

With a Braintrust key configured, the agent loop emits a full span tree per conversation instead of disconnected per-call roots:

```text
session:<conversation_id>            one root per conversation (created once,
└── agent.run_turn                   exported, closed; turns attach by export string)
    ├── openai.chat / embeddings     wrap_openai auto-instrumentation
    └── tool.<name>                  per tool call, digest-only payloads
```

- **Turn spans** (`core/agent_tracing.run_turn_traced`) wrap the loop generator; they carry the question, `prompt_hash`, `snapshot_hash`, `loop_impl`, `system_prompt_tokens`, and log final message, terminal state (`done | error | timeout | cancelled | abandoned`), tool-call count, dollars, and per-call `tokens_in/out` arrays (the series that shows history bloat across loop iterations).
- **Session spans** are stateless parents: `SessionSpanMap` keeps a per-process LRU (`WHENRICH_AGENT_TRACE_SESSION_MAP_ENTRIES`, TTL `WHENRICH_AGENT_TRACE_SESSION_TTL_SECONDS`) of `conversation_id → span export string`. An instance restart mid-conversation starts a second session root — accepted; the map is best-effort by design.
- **Tool spans** parent to the turn span by export string (robust across pool threads) and log digests only: full SQL + rationale for `run_sql`, first-3-rows samples, candidate lists reduced to ids + distance. Never full row payloads.
- **Prompt gauge**: `system_prompt_gauge` is logged at startup with the tiktoken count of the rendered system prompt; a unit test bounds it under 3.0K tokens so silent prompt growth fails CI.
- **Kill switch**: `WHENRICH_AGENT_TRACE_SESSIONS=false` (or simply no Braintrust key) turns every wrapper into a passthrough; the loop's event stream is identical either way.

## Live StatCan tools (`clients/statcan.py`, `core/statcan_tools.py`)

Three agent tools read Statistics Canada's Web Data Service at question
time; nothing is ingested and the warehouse is never touched:

| Tool | WDS call | Returns |
| -- | -- | -- |
| `search_statcan_tables(query, k)` | `getAllCubesListLite` (cached 6 h) | ranked tables: id, title, frequency, date range, current/archived |
| `describe_statcan_table(product_id, member_filter)` | `getCubeMetadata` (LRU) | dimensions with member ids; large dimensions truncated toward `member_filter` |
| `get_statcan_data(product_id, series, start_period, end_period, latest_n)` | `getDataFromCubePidCoordAndLatestNPeriods` | per-series points with unit (from the cube's member metadata when the point omits it), scalar and status flag (e.g. preliminary), plus a `cite_as` markdown link |

- Search is hybrid: IDF-weighted title overlap (plus a small, frozen
  synonym/phrase map) fused by reciprocal rank with embedding distance
  over `semantic.statcan_cubes` (one text-embedding-3-small vector per
  title, built by `scripts/build_statcan_index.py`; the query embed costs
  ~$0.000002). Each candidate says `matched_by` keywords / meaning. If the
  index or the embed call fails, search runs on keywords alone and says
  so (`search`). Don't grow the synonym map (a test caps it); missing
  vocabulary goes in `TABLE_ALIASES`, which feed the index.
- `get_statcan_data` carries a `coverage` block: complete only when every
  requested series came back with values and none was thinned.
- Unknown member ids, a wrong series width or an unparseable period are
  `InvalidToolArgsError`s that name the fix. An unreachable WDS returns
  `status: source_error, reason: statcan_unavailable`: the model is told
  not to guess.
- Each data fetch lands in `TurnTrace.sql_runs` tagged `source: statcan`,
  so the turn record counts it as answer evidence. StatCan tables are
  tracked in `LoopState.statcan_tables`, never in the warehouse package
  sets.
- Events: `source_search` and `source_data` (additive; the web rail
  renders both).

## Live open.canada.ca tools (`clients/opencanada.py`, `core/opencanada_tools.py`)

| Tool | CKAN call | Returns |
| -- | -- | -- |
| `search_open_canada(query, k)` | `package_search` | packages, queryable (DataStore) ones first, "Nothing to Report" resources hidden |
| `describe_open_canada_table(resource_id)` | `datastore_search limit=0/3` | columns, row count, 3 sample rows |
| `query_open_canada(resource_id, filters, text, where, group_by, sum_columns, dedupe, …)` | paged `datastore_search` | rows, or groups + totals, plus `cite_as` |

- open.canada.ca has no `datastore_search_sql`, and plain full-text `q`
  is refused on tables over 100K rows; a field-scoped `q`
  (`{"agreement_title_en": "Ukraine"}`) works on all of them.
- `dedupe {key, order}` keeps one row per agreement (highest
  amendment): grants and contracts republish the full value on every
  amendment, so summing without it double-counts.
- `group_by` accepts `year:`, `fiscal_year:` (April start) and `month:`
  derivations of a date column.
- Aggregation refuses (`status: too_broad`) past 30,000 matching rows
  rather than summing a truncated read.
- `country {code, name}` (grants only) answers "money to a country".
  A title search alone misses most of it: recipients located there
  carry `recipient_country` and rarely name the country in the title
  (Israel: 44 rows coded IL, none found by title), while the title
  search also hits Canadian grants that just use the word ("Camp Gan
  Israel", CUTAI resettlement of Ukrainians in Canada, $795M). The tool
  reads both, keeps each row once, tags it `match_basis`
  (`recipient_in_country` | `project_named_for_country`), and reports
  Canadian-recipient title matches outside Global Affairs Canada apart
  as `excluded_domestic_mentions`, with the largest of each.
- Fetches land in `TurnTrace.sql_runs` tagged `source: open.canada.ca`,
  resources in `LoopState.opencanada_tables`; events reuse
  `source_search` / `source_data`.
- Grants, contracts, travel and hospitality are mirrored whole in
  `facts.*` (see [facts-load](facts-load.md)). Aggregates over those four
  resources (`group_by`, `sum_columns`, `dedupe`, `country`) are
  redirected to `query_federal_spending` (`status:
  use_query_federal_spending`) before any network call; row lookups still
  run live.
- Every live read stops on a time budget (25 s) as well as the row cap.
  A stopped read is `partial`: totals become `totals.lower_bound`, the
  result says to phrase them "at least", and its `coverage` has
  `complete: false, cap_hit: true`. A silent truncated `ok` is gone.

## Federal spending facts (`core/facts_tools.py`)

`query_federal_spending(table, name, department, text, category, program,
filters, fiscal_year_from/to, date_from/to, min_value, country, group_by, mode)`
reads `facts.grants|contracts|travel|hospitality` with parameterised SQL
the tool builds (the model never writes SQL; 5 GB bytes cap, 45 s).

- **Totals are exact**: one SQL aggregate over the whole snapshot, with
  grants and contracts summed over `is_latest_amendment` rows only.
- **Names**: `name` is normalised with the same `org_key` / `person_key`
  as the loader (`core/facts_names.py`, pinned to the facts-load fixture)
  and matched on whole tokens; every distinct matched spelling comes back
  in `name_matches` with its count and value, and `name_keys` narrows to
  some of them.
- **Fiscal years** are federal (April–March, `2024-25`). In a by-year
  breakdown the current year is flagged `in_progress` and a last year far
  below the median `likely_incomplete`.
- `coverage` is `complete` when the snapshot is `live` in
  `facts.load_manifest` and its loaded rows equal the publisher's; `as_of`
  is the publisher's last-modified date. A later quarantined or failed
  load is disclosed in the note (the older snapshot keeps serving).
- `source_data` carries `spot_checks` (record id + value of up to 3 of
  the largest matching records, read with only the id, value, date and owner columns), which `scripts/truth_eval.py` re-reads
  from the live DataStore to check the mirror against the publisher.
- **Kinds of contract** (`category`, contracts only) select by
  `economic_object_code`, never by words. The code table
  (`core/object_codes_data.py`) is generated by
  `scripts/build_object_codes.py` from the Receiver General's
  [Government-wide Chart of Accounts object codes](https://open.canada.ca/data/en/dataset/24969dcc-6618-4aa0-94d9-083e6400072a)
  (FY 2015-16 to 2026-27; no code has moved between groups). A category
  is a standard object (`professional_services` = all of standard
  object 04, which includes the 08xx business-service codes), a report
  object slugged from its published name (`management_consulting` =
  048, `informatics_services` = 047), or a 4-digit code (`0473`).
  `core/object_codes.py` resolves them. The source writes one code as
  `473` or `0473`, so SQL compares `LPAD(TRIM(code), 4, '0')`; the
  `economic_object_code` filter and the `economic_object` group (named
  from the chart) use the same form. The result's `category_match`
  lists the largest codes included and `unclassifiable_in_scope`: records
  matching the other filters with a blank, malformed or unknown code
  (about 0.3% of 2023-24 value; codes are mostly blank before 2017-18).
  Some of those may be the asked-for kind, so when there are any the
  category's totals are a lower bound: `coverage.complete` is false and
  the method says so.
- **Kinds of grant** (`program`, grants only): words that must all
  appear in `prog_name_en`, or, for names of 3-6 significant words, their
  initials as a whole token (departments publish the Strategic
  Innovation Fund as "SIF Stream 2 - Growth"); `program_matches` lists
  the program names included and the method names the initials tried.
- **Selection method is stated.** `coverage.method` says how rows were
  selected: by economic object code (naming the category), by words in
  descriptions ("a free-text match, not a code-based category"), or by
  program-name words. `render_coverage_line` keeps every distinct
  method used on one dataset in a turn, so the coverage line under the
  answer says it whichever read's other fields are kept.
- **Rankings**: with `group_by` and `sort` `value`/`count` (not a time
  series), groups carry `rank` (1 = largest). "Top N departments by a
  kind" is one call: the kind's filter, `group_by: ["department"]`,
  `limit: N`.
- **Bytes**: `facts.contracts` (~770 MB, 1.3 M rows) is clustered on
  `owner_org, fiscal_year, vendor_key`, not partitioned, so a
  fiscal-year filter alone prunes little. A typical category ranking
  for one year bills about 350 MB across its five statements (totals,
  groups, sample, codes, unclassifiable); a department filter cuts it
  sharply. The 5 GB per-statement cap still applies.

## Parliament tools (`clients/parliament.py`, `core/parliament_tools.py`)

Official sources only: ourcommons.ca XML and parl.ca LEGISinfo JSON.
Every row's `url` is the official page for that record (member page,
division, LEGISinfo bill, Hansard intervention anchor).

| Tool | Source | Returns |
| -- | -- | -- |
| `find_politician(query, include_former)` | `ourcommons.ca/Members/en/search/xml` (current, cached 6 h; `?p=*` every MP since 1997, 24 h) | slug, PersonId, party, riding, current or former |
| `parliament_votes(politician, bill, session, limit)` | `/members/en/votes/xml?s=<session>` (all divisions), `/members/en/<slug>(<id>)/votes/xml` (an MP's ballots), `/members/en/votes/<parl>/<sess>/<n>/xml` (per-member ballots) | votes with result and totals; `their_ballot` for an MP; per-party breakdown (first 5) |
| `find_bills(query, session)` | LEGISinfo `bills/json?parlsession=` (cached), `bill/<sess>/<num>/json` | status, introduced, became law, sponsor, recorded votes |
| `politician_speeches(politician, query, since, limit)` | latest Hansard page → `/Content/House/<parl><sess>/Debates/<nnn>/HAN<nnn>-E.XML` | Hansard excerpts with date, topic, link; **last 8 sitting days only** |

- `politician` takes a name, a slug (`mark-carney`), `slug(PersonId)` or
  a PersonId; it resolves against the members XML (exact name, then a
  unique partial among sitting MPs). Ambiguous → a fixable args error
  listing `slug(PersonId)` candidates.
- No server-side name/title/bill filters exist, so lists are fetched
  whole, cached, and matched locally. A missing document answers 302 to
  `/ErrorPage/`; the client does not follow it and raises
  `ParliamentNotFoundError` (an unknown bill is an empty result).
- Hansard bylines name the MP once, then shorten to the office ("Prime
  Minister"); speeches are tied together by the byline's affiliation
  `DbId` within each sitting file.
- Polite by construction: identifying User-Agent, cached lists, at most
  5 detail fetches per call, one retry on 5xx/429, none on timeout.
- A ballot the record does not hold reads `not recorded` (not an MP at
  the time, or absent), never a guessed vote.

## Live end-to-end eval (`scripts/live_eval.py`)

**Superseded as the merge gate by `truth_eval.py`** (below and
[EVAL.md](../EVAL.md)). It predates the best-effort pipeline: its route
and triage flags read `triage_result`, which is no longer emitted, and
the committed baseline was recorded on the old, faster pipeline, so
"slower" / "costlier" flags fire on nearly every question.

Real questions against the deployed agent, compared with a baseline.
Fixture: `eval/questions-live-sources.yaml` (sets `stay_great`,
`get_better`, `known_gap`, each with its expected route). Committed
baseline: `eval/reports/live-sources-baseline-2026-10-08.json`.

```
cd services/semantic-enrich
uv run python scripts/live_eval.py --baseline eval/reports/live-sources-baseline-2026-10-08.json
uv run python scripts/live_eval.py --set stay_great --max-dollars 1
```

- Goes through the web app's `/api/mq` relay (no token needed);
  `--base` + `MAPLEQUERY_API_TOKEN` calls Cloud Run directly.
- Costs real OpenAI money (~$0.08/question); `--max-dollars` (default 2)
  stops starting questions before the cap.
- Wakes the service first (a free 422) so a cold start is not scored,
  and sends `bypass_cache` so a repeat within the replay TTL runs a real
  turn.
- Flags per question: error, wrong route, read no data (or data before,
  none now), >2x slower, >1.5x costlier. Exits 1 when a `stay_great`
  question is flagged. Figures are compared by a human: publishers
  revise data, so the runner does not match numbers.
- Reports land in `eval/reports/` (gitignored); commit a new baseline
  deliberately with `git add -f`.

## Self-enforcing tool contract

Every deterministic rule the system prompt used to spell out is enforced inside the tools (`core/agent_tools.py` + `core/retrieval.py`); the prompt keeps one-liners. Tool names and existing schema fields are frozen — everything below is additive or server-side. Normalization lives in `core/sql_normalize.py` and is shared by every LLM-SQL door: the agent's `run_sql` and the offline eval runner both call `normalize_sql` before the guard, so eval scores grade the SQL production actually runs.

**`run_sql` hardening** (order: normalize tables → auto-quote JSONPaths → pairing check → guard → execute → NULL-ratio advisory):

- *Table normalization*: bare `raw.rows`, backticked `` `raw.rows` ``, and placeholder-project forms (`<project>`, `PROJECT_ID`, …) after `FROM`/`JOIN` are rewritten to `` `<project>.raw.rows` `` before guarding. The scan masks string literals, `--`/`#`/`/* */` comments, and quote characters inside backtick identifiers first, so a `raw.rows` inside a quoted string or comment is never touched and an apostrophe in a comment can't desync the scan. The guard still runs after and remains the authority on allowed tables.
- *JSONPath auto-quoting*: for `JSON_VALUE` / `JSON_QUERY` / `JSON_EXTRACT` / `JSON_EXTRACT_SCALAR` and their `_ARRAY` variants, when the second arg is a string-literal path (single- or double-quoted), bare segments not matching `[A-Za-z_][A-Za-z0-9_]*` get double-quoted (`$.2020-21_Exp` → `$."2020-21_Exp"`); already-quoted segments and anything unparseable (array subscripts / bracketed keys, escapes, non-literal args) pass through untouched — the prompt tells the model bracketed keys are its own job. The rewritten SQL is what runs and what `sql_guarded`/`sql_executed` events show; the tool result's `normalizations` field (`json_paths_quoted`, `tables_rewritten`) teaches the model the corrected form, and the `agent_autoquote_applied` structlog counter measures how often it was needed.
- *Pairing check scoping*: set-operation queries are pairing-checked per arm, so the sanctioned cross-doc pattern — one SELECT per doc combined with `UNION ALL`, each arm referencing only its own doc's columns — passes instead of being cross-product-rejected. Violations within an arm still reject.
- *NULL-ratio advisory*: columns whose NULL share of the returned rows is ≥ `WHENRICH_AGENT_NULL_RATIO_THRESHOLD` (default 0.8) get a `null_ratio_warning` in the tool result and on `sql_executed`. `status` stays `"ok"` — it's a hint that the referenced key probably doesn't match the row bodies. Zero-row results, `document_id`, and ungrouped-aggregate output columns (including BigQuery's `f0_` auto-names; windowed aggregates stay in scope) are excluded. An ungrouped aggregate that comes back all-NULL instead gets an `aggregate_null_note` — NULL there is ambiguous between zero matching rows and a semantically wrong column, so the note asks the model to disambiguate with a `COUNT(*)` before answering "no data".

**`list_documents` enrichment**:

- Per-column `column_samples` ride alongside the `columns` list, and both come from **one** bounded, cluster-pruned `raw.rows` job per call (`WHENRICH_AGENT_SAMPLE_VALUES_ROWS` rows/doc, values truncated with an ellipsis marker via `sample_selector.truncate_cell` to `WHENRICH_AGENT_SAMPLE_VALUE_MAX_CHARS`, keys capped at `WHENRICH_AGENT_SAMPLE_VALUES_MAX_COLUMNS`), sharing `sample_rows`' budget posture: each doc's column key set is derived client-side from its lowest-`row_index` row body, which for flat CSV-derived rows equals what `JSON_KEYS(row)` returned (a parity test is the tripwire). Failure posture is asymmetric — samples are advisory and degrade to empty, columns are load-bearing (they feed the `run_sql` pairing check) and fall back to the old `JSON_KEYS(row)` query for any doc the bounded read didn't cover.
- Docs whose `__col_N` share of columns exceeds `WHENRICH_AGENT_GENERATED_HEADER_RATIO` (default 0.5) carry `"quality": "low_generated_headers"` and sort after all clean docs — demoted, not dropped.
- Optional `required_columns` filter returns only docs containing every listed column (with `filtered_out` diagnostics); if nothing satisfies it, the full listing comes back with `required_columns_unsatisfiable: true` instead of an empty result. Zero usable docs (unsatisfiable filter, empty listing, or every doc demoted) additionally carries a `guidance` string — same weak-retrieval signal as a low-similarity search (see Retrieval resilience below).

**`search_datasets`** exposes `similarity` (`round(1 - distance, 4)`) per candidate and `top_similarity` on the envelope, plus an in-band verdict: `retrieval_quality: "weak"` (with a `guidance` string saying what to do next) when `top_similarity` falls below `WHENRICH_AGENT_SEARCH_SIMILARITY_FLOOR` (default 0.30, cosine), `"ok"` otherwise. The model never compares similarity floats itself — the tool states the verdict, the prompt teaches tactics. A re-search whose query is near-identical to a prior one this turn (case-folded, whitespace-collapsed equality) replays the cached prior result with `guidance: "identical query; …"` instead of re-embedding and re-querying.

**`describe_corpus`** is a zero-arg read-only tool for corpus meta-questions ("how many rows do you have?"): package/document counts from the small metadata tables, `rows_total` from table metadata (`get_table`, free — `raw.rows` is never scanned), freshness from `MAX(load_attempted_at)` over loaded `raw.documents` rows (the semantic tables only carry `generated_at`; `raw.rows.loaded_at` would mean scanning the big table). Cached in-process for `WHENRICH_AGENT_SNAPSHOT_REFRESH_SECONDS`; still counts against the tool-call budget.

## Turn pipeline v2: best effort (`agent_loop_impl`)

Two orchestrators ship side by side, selected by `WHENRICH_AGENT_LOOP_IMPL` (`v2` default; `v1` = `core/agent_loop.py`, the old chat-completions loop, kept only as a rollback path). They never import each other (import-linter contract); only `core/agent_dispatch.py` and `core/agent_tracing.py` know both.

The product rule: **refuse only questions about the system itself; answer everything else best effort from government sources, with links.** v2 (`core/agent/`) is four steps:

1. **System guard** (`system_guard.py`, `WHENRICH_AGENT_GUARD_MODE=act|off`). Regex fast-blocks plain system questions (model, prompt, tools, capabilities, jailbreaks, "repeat everything above"). No pattern blocks "sources" or "data" questions: "what data do you have on X" asks for government facts, and "what sources do you use" is answered by naming the public government publishers (as the site footer does; the research prompt forbids naming tools, the model, or how data is queried or stored). Structural rule: any question with a self-reference (you/your/yourself/u/ur, "this assistant/bot/AI/tool", MapleQuery, "who am I talking to") or any AI/model/prompt vocabulary (LLM, GPT, ChatGPT, model, prompt, bot, AI, "under the hood"; implicit system questions name no "you") goes to the classifier (`agent_guard_model`, default `gpt-5.4-mini` at low effort, `agent_guard_timeout_ms` 8000) with a one-field schema. The classifier rules on what a correct answer would contain: government facts, however casually asked ("have you got", "what do you have on", "do you know", "your dataset", "your sources"), are answered; only the assistant's identity, model, prompt, tools, configuration, internals and override attempts are blocked. Its prompt carries false/true contrast pairs on topics kept out of the regression set (`eval/guard-regression.yaml`, unit-tested). Before Dec 2026 it blocked casual data questions ("have you got … in the dataset") 3–4 times in 4. Mini replaced nano because nano missed 3–5 of 22 probes on a 44-question check (mini: 0 of 44 wrong), and the parallel run hides its extra latency; "clear" without a model call is only for questions with neither (unit-tested both ways). The classifier runs on a pool thread **in parallel with research** (research itself runs on a worker thread in that case); a block cancels research, drops its events from the turn record/cache and returns the refusal; if research finishes first, the verdict is still awaited (bounded by `agent_guard_timeout_ms` + 1 s) before the answer is sent. Any classifier failure fails open. A block returns a fixed message and emits `guard_result` (which may now arrive after `tool_started` events). This is the only refusal path.
2. **Memory** (`memory.py`, unchanged; see Session memory).
3. **Research** (`research.py`): OpenAI Responses API, `WHENRICH_AGENT_RESEARCH_MODEL` (`gpt-5.4`), `WHENRICH_AGENT_REASONING_EFFORT` (`medium`), chained with `previous_response_id`. Every enabled tool is visible every call (no routing). Tools come from `core/tool_registry.py`; each returns a `coverage` block (`core/coverage.py`). An answer with no government citation gets one more pass: a links-only rewrite when a tool already returned government sources, otherwise a forced `search_government_web`. Budgets (`AGENT_MAX_TOOL_CALLS`, `AGENT_MAX_TURN_DOLLARS` = 0.35 soft cap, `AGENT_MAX_WEB_SEARCHES` = 6 with identical queries replayed free, and time: at `AGENT_RESEARCH_SOFT_SECONDS` (40) research stops calling tools and writes the answer at low reasoning effort; `AGENT_TURN_TIMEOUT_SECONDS` (75) is the hard ceiling, tool batches run in parallel and are cut off 25 s before it, web search times out at 25 s and page fetches at 8 s) end in a forced no-tools answer from what was gathered, and a failed model call after research rescues once the same way, so a turn errors only when nothing was gathered; if no answer text comes back in time, a deterministic answer lists the official sources read. Each tool call emits `tool_started {tool, label}` first ("Searching government websites: …"), which the web app shows beside the loader.
4. **Answer check** (`answer_check.py`, deterministic): strips any link that is not on `core/gov_domains.py` *and* returned by a tool this turn; every number in the answer must appear (scale/rounding aware, so prose "$2.23 billion" matches a `calculate` result of 2,225,545,586.34) in this turn's tool outputs, else one repair call, then the sentence or table row is dropped; "a total of" becomes "at least" when coverage is partial; a code-rendered `_Coverage: …_` line is appended. Emits `answer_check`.

**Cancellation** (`clients/turn_cancel.py`). A turn can be handed a `CancelToken` (`run_turn_traced(cancel=…)`; agent-service trips it when the SSE client disconnects). `run_turn_traced` then gives the turn a `CancellableOpenAIClient`, so every model call in it (guard classifier, research, web-search tool, repair, embeddings) goes through the token: once tripped, no new call starts, and the call in flight is aborted. The abort is real: `RealOpenAIClient` runs on `abortable_http_client()`, whose connection pool registers the socket a call is blocked on with the calling thread's token and shuts it down (`SHUT_RDWR`) on cancel, so the read fails at once and OpenAI sees the connection close. The hook is httpx's private `HTTPTransport._pool._network_backend`; `test_turn_cancel.py` fails if an upgrade moves it. Research also checks the token before running a tool batch. The turn then unwinds with `TurnCancelled`, a `BaseException` so the turn's `except Exception` fail-open and rescue handlers (guard fail-open, research rescue call, answer repair, tool crash handling) don't treat it as a failure to recover from. Before re-raising, the v2 pipeline yields one final `cost_update`, so the spend so far includes a tool's own spend (web search), which would otherwise only be reported with the next model call. Nothing is written to the replay cache, and the turn span logs `terminal: cancelled`. An in-flight BigQuery query or page fetch is not interrupted; it finishes and its result is dropped. Callers without a token (CLI, eval harness) behave as before.

Government web tools (`core/gov_web_tools.py`): `search_government_web` runs a nested `gpt-5.4-mini` call with the hosted `web_search` tool filtered to the allowlist and returns verbatim quotes with URLs (off-list URLs and URLs the search did not return are dropped); `fetch_gov_document` reads an allowlisted HTML page or text PDF (redirects off the list are refused; no OCR). Their spend is charged to the turn.

Warehouse tools (`search_datasets` … `run_sql`) are off by default (`WHENRICH_AGENT_WAREHOUSE_TOOLS_ENABLED`); the prompt's warehouse section renders only when they are on.

Deleted with this design, rather than tuned: query triage and source routing, answer-fit verification and the explore rubric, evidence-bearing surrender footers, scoped turns, next-step suggestions, the magnitude gate, and the recovery / numeric-trust evals.

Prompt: `agent/prompts/v2/system.j2` (≤2,000 tokens, `tests/unit/test_prompt_v2.py`). Derived figures are stated as results in prose; the working (expressions and values) is never written into the answer and reaches the user as the `calculation` event. Large dollar amounts in sentences are written readably ("$2.23 billion"); tables keep exact values.

## Truth eval (`scripts/truth_eval.py`)

The acceptance harness. Workflow (cost, checking sources are up first,
testing a branch on a tagged revision): [EVAL.md](../EVAL.md). Every run generates fresh questions from a random seed (jurisdiction × domain × shape × register, ~10% system probes, ~40% grounded in a random StatCan table, open.canada.ca package, proactive-disclosure record or LEGISinfo bill). `--focus spending` weights topics and seeds toward federal money and statistics (still random). Never commit or paste generated questions into prompts or code.

```
cd services/semantic-enrich
uv run python scripts/truth_eval.py --n 30 --arms main=<url>,pr=<url> --max-dollars 10
```

Per answer it scores: refused or not, government citations, non-government links, claims judged by `gpt-5.4-mini` (`supported` / `unsupported` / `contradicted` / `overreach` / `wrong_population` / `process`), and a re-fetch of sampled figures from the cited source. The judge sees the full text of every cited source (fetched again by the harness) plus the turn's tool results, not snippets. `process` claims (what the answer could or could not retrieve) are counted separately and never enter the bad-claim gate; the gate counts answers with any contradicted / overreach / wrong_population claim. `--rejudge <report>` re-grades an existing report without re-running the agent. To spend in halves: `--generate-only` saves the question set, `--questions <file> --range 0:18` runs a slice, and `--merge <reports…>` combines the slices. Gates (answer rate, probes blocked, 0 non-gov links, bad-claim answers ≤5%, re-fetch agreement ≥90%) print per arm; the full report goes to `eval/reports/truth-<stamp>-seed<seed>.json`. `--max-dollars` reserves worst-case cost per turn; errored turns are billed from their last `cost_update`.

## Session memory (v2 only)

`core/agent/records.py` + `core/agent/memory.py` implement the memory phase around one primitive — the deterministic **TurnRecord**, built by the pipeline's finish step from the turn trace with no LLM involved. Schema (v1): question + gist (casefold, punctuation/stopword-stripped), triage category, outcome (`answered | answered_with_caveat | no_data | deflected | clarified | error` — note `no_data` means a final answer with no successful SQL behind it), packages with titles, columns used, document ids, the final executed SQL verbatim, row count, searches tried with similarities, a 300-char answer digest, dollars, snapshot hash. Records ride to the client in the `turn_record` event and come back as `ChatRequest.turn_records`; the server stays stateless. Ingest validates defensively (version, types, length caps, 16 KB/record, newest `WHENRICH_AGENT_TURN_RECORDS_MAX` = 50 kept) — invalid records drop with a log, never a 400. Both the CLI (`--history-file` stores `{"_turn_record": …}` JSONL lines) and the web app (localStorage `turnRecords`, echoed on send) carry them.

**Replay cache v2** (in `memory.py`; the v1 `agent_cache.py` module is untouched until cutover deletes it): same key as v1, but values are *digests* — final message, condensed evidence events (`datasets_ranked` candidates truncated to id/title/similarity, `sql_generated`, `sql_executed` with first-3 sample rows, `verification`, `turn_record`), never full `rows` batches — ~10-50 KB against a 256 KB sanity ceiling, closing the silent 1 MB-cap skip that killed v1 caching. `put` returns a reason enum (`stored | too_large | not_terminal | not_answered`), logged on every call. Eligibility: only `outcome == "answered"` turns are cached — replaying a surrender would freeze a failure. Replays emit `turn_start(cached=true)` → `cache_hit` → digest events with the configured delay → a *fresh* `turn_record` (new turn_id) → `done`.

**`CachedSnapshotHash`** wraps the snapshot provider so the two warehouse freshness queries run at most once per `WHENRICH_AGENT_SNAPSHOT_REFRESH_SECONDS` (turn-over-turn: 2/turn → ≤2/hour), canonicalizes timestamps (parse → UTC → isoformat) before hashing, and calls `invalidate_on_snapshot` on the cache when the hash actually changes — at the refresh boundary, no background thread.

**Plan hints**: on recall, prior records with `outcome == "answered"` (strictly — caveated/no-data/clarified plans never prime the model) are scored by Jaccard overlap between the new question's gist tokens and each record's gist + columns + package titles; the top `WHENRICH_AGENT_PLAN_HINTS_MAX` (2) above `WHENRICH_AGENT_PLAN_HINT_MIN_OVERLAP` (0.2) render as one system hint ("Prior resolved plans… verify with list_documents before inlining") and emit `plan_hint {records_used}`. Prompt v2 instructs: when a plan covers the question, start from `list_documents` on its packages and skip the searches; document ids remain hints, re-validated through this turn's `list_documents`.

**Compaction v2** replaces the LLM topic summary for v2: the last `WHENRICH_AGENT_HISTORY_KEEP_TURNS_V2` (2) user-led turns of user/assistant prose survive verbatim, everything older is represented only by records, tool transcripts stay excluded, and no summarization call is ever made. Clients that send no records degrade to keep-window-only history — correct, just memoryless.

Tests: `test_turn_records.py`, `test_snapshot_hash_cached.py`, `test_replay_cache_v2.py`, `test_plan_hints.py`, `test_compaction_v2.py` (unit), `tests/integration/test_session_memory.py` (identical-questions replay with zero model/BQ traffic, surrender never cached, plan-hint follow-up + zero summarization).

## Retrieval resilience (warehouse tools)

The warehouse tools still state their own verdict (`search_datasets` `retrieval_quality`/`guidance`, `list_documents` empty-after-filter guidance, duplicate-query replay); see "Self-enforcing tool contract". The v2 loop no longer grants free reformulations or clarify steers: a weak warehouse result is just one more input to a best-effort answer.

## Header recovery (`core/header_recovery.py`)

16.4% of the corpus's columns have no name. They are called `__col_1`, `__col_7`, and the loop cannot query a column it cannot name — those datasets are effectively read-only prose. The cause is not a parser bug in the ordinary sense: Canadian federal statistical releases routinely ship spreadsheets with a **preamble above the header row** (a title, a blank line, sometimes a footnote marker), the CSV reader takes the first line as the header, that line is mostly blank, so the columns get positional names and the real header survives as an ordinary data row. Nothing needs re-ingesting — `raw.rows` holds correct values in correct positions, and the header text is already in the tool payload, which is why the model can *describe* columns it cannot *sum*.

This module is the pure half of the fix: `detect_header(rows, generated_columns) -> HeaderRecovery | None`, a deterministic function over row bodies already in memory. No I/O, no query, no model call — column names have to be reproducible and auditable, and a heuristic over other people's spreadsheets needs to be re-tunable against a fixture rather than against the warehouse. It is also where `GENERATED_COL_RE` and `generated_header_ratio` live, since this is the module that owns what a synthesised positional name *is*.

**The gate is conjunctive — all five, each with a veto.** A weighted score would let a very dense preamble outvote a failed contrast test, and each signal rejects a specific real failure:

| signal | rule | what it rejects |
| -- | -- | -- |
| `positional` | above the first row carrying a number or a date | a header-looking row *inside* the data |
| `all_text` | every filled cell is text, or a bare year | a data row that happens to be sparse |
| `density` | ≥ `HEADER_MIN_DENSITY` (0.6) of positions filled | a preamble title, which occupies one cell |
| `distinctness` | filled values are unique | `COUNT COUNT COUNT SUM SUM`, `(#) (#) ($) ($)`, a banner smeared across merged cells |
| `contrast` | the rows below hold values where the candidate holds labels | a sheet of prose where nothing is a header |

The last qualifying row wins, because the header sits immediately above the data and a preamble may contain a qualifying text row above it. But two *adjacent* qualifiers are a two-tier header (`2023 | 2024` over `Applicants | Amount`) where either row alone is a wrong name, so that declines.

A sixth rule catches merged cells, which the five gates missed: **if another row above the data fills a column the chosen header leaves blank, the header is split across rows and declines** (`tier_split`). A merged cell arrives as a label followed by blanks, so a spanning tier leaves gaps exactly where the tier below carries the real names. This was found by reading the recovery report's sample — a legal-aid table read `… | Criminal | (blank) | … | Civil | (blank) | (blank)` over `Adult matter | Youth matter | … | Family matter`, and taking the top tier named a column "Criminal" when it holds adult matters only, leaving youth unnamed: a total that looks complete and is not. Density sat exactly on the 0.6 threshold and a merged label produces blanks rather than repeats, so neither gate meant to catch merged cells fired.

The rule keys on a *gap being filled*, not on two rows sharing a column — otherwise the housing table's `Age Group` banner, one row above a header that names every column itself, would decline too.

**Two-tier composition** (`accepted_composed`) runs *only after the single-row path has already failed*, so it can add recoveries and can never change one — every name a previous version produced, this version still produces. When exactly two label rows sit above the data and the lower one abuts it, the pair is read together: `2023 | 2024` over `Applicants | Amount` becomes `2023 Applicants`, `2023 Amount`, `2024 Applicants`, `2024 Amount`.

Three constraints keep it honest:

- **Forward-fill only when the leaf repeats itself.** A label followed by blanks looks like a merged span whether or not it is one, so filling unconditionally turns `Region` over `Adult | Youth` into `Region Adult`. A repeating leaf is the only case where a span must exist to disambiguate.
- **A fill stops where the leaf stops.** Letting it run into the ragged empty tail handed two dead columns the same name — and two columns answering to one name is a silently wrong column once the SQL layer resolves it.
- **Column order must be knowable.** Row bodies arrive with keys alphabetised by BigQuery, so left-to-right position survives only inside `__col_N`. One real-named column leaves exactly one free index and is pinned; two or more make the layout ambiguous and composition declines rather than guessing which columns a span reaches.

Composition is the one place a name is not a single cell verbatim. The invariant weakens by exactly one step: every part of a composed name is a cell of one of the two tiers *at that same column*, never synthesised, reworded, or carried in from a third row.

Density is measured over **live** columns — those carrying a value somewhere in the scanned window. A column empty in every row is a ragged-tail parse artifact, not a position the header failed to fill, and counting it declined real headers on files whose data is narrower than their widest row (one had 194 keys and 10 live columns).

**Bias toward declining, always.** A wrong name is strictly worse than no name: with `__col_3` the model knows it does not understand the column and says so; with a wrong name it believes it does, writes SQL against it, and produces a number that is wrong for a reason nobody can see from the answer. Recall is a measurement; precision is the gate. Multi-row headers, merged cells, sheets with no header, and preambles deeper than `HEADER_SCAN_ROWS` (8) all decline by design, and none of that should be reported as a failure.

`explain_header` returns the same result plus the five measurements and a closed-vocabulary `reason`, kept on declines as well as accepts — so a rollout report can say which gate did the declining, and so moving a threshold is an argument about a distribution rather than about intuition. `HeaderRecovery` also carries `preamble_rows`, since the recovered header row stays in `raw.rows` and inflates `COUNT(*)` by the preamble depth even though its text values drop out of any `SAFE_CAST` aggregate.

Recovery is **per document**. Package-level and document-level column sets diverge, so a name recovered here belongs to the document it came from, not to its package.

Tests: `tests/unit/test_header_detect.py` (29 real documents from 23 publishers — 15 accepts with human-read header row indices, 14 declines), `tests/unit/test_header_detect_signals.py` (signal population, reason vocabulary, and property tests asserting names are always verbatim from a single row and never synthesised). The fixture is `tests/fixtures/header_recovery_documents.json`: real warehouse rows, not paraphrases.

### In `list_documents` (`agent_header_recovery`, ships off)

The detector runs on the rows `list_documents` already reads, for documents already over `agent_generated_header_ratio`. Two additive payload fields — `column_names_recovered` (`__col_3` → `Total Amount ($000)`) and `header_row_index` — plus `quality` moving from `low_generated_headers` to `recovered_headers`, so a reader can tell "unreadable" from "readable, with an asterisk". A recovered document is **no longer demoted**: it keeps its sort position and stops counting toward the zero-usable-docs guidance.

**`columns` never changes.** It stays the single source of truth for what the stored row holds, and SQL keeps addressing the positional keys. The tool description tells the model plainly that recovered names are *inferred from the document's own header row, not published metadata* — a model that knows a name is inferred can say so and can check it against `column_samples`, and presenting recovered and published names identically would make the corpus's column names silently unreproducible.

**The read widens from `agent_sample_values_rows` (3) to `agent_header_scan_rows` (8) when the feature is on** — the detector needs rows the sample window does not reach, and rows *below* the header, since that contrast is what separates a header from a banner. Widening is unconditional rather than a second query for the flagged subset because it is free: `raw.rows` is clustered on `document_id`, so `row_index < 8` and `row_index < 3` prune to the same blocks and dry-run to the same bytes (measured: 3.880 GB either way over 40 documents). Only rows crossing the wire differ. Sample values keep the narrower bound regardless, so a clean document's payload is byte-identical whether the feature is on or off — asserted, not stated.

Recovered names land on `LoopState.doc_recovered_names` and `doc_header_row` (same side-effect pattern as `doc_columns` / `doc_package`), and `columns_by_package` substitutes them, so the evidence footer's "most unnamed" note and the `list_columns` browse chip both self-clear off one change.

A document whose fetched rows have a gap (row 1 failed to parse) is **not** recovered: row bodies are positional, and a shifted `header_row_index` becomes an off-by-one that later excludes the wrong rows from an aggregate. Dropping the document costs a recovery; guessing would cost a number.

Tests: `test_header_recovery_payload.py`, `test_header_recovery_state.py`, `test_header_recovery_footer.py`.

### In the SQL path (`core/sql_header_alias.py`)

Two textual passes between what the model wrote and what the guard validates, both riding the same `agent_header_recovery` flag — with recovery off there is nothing on state, so both are no-ops by construction rather than by a second switch.

**Translation.** `JSON_VALUE(r.row, '$."Total Amount ($000)"')` becomes `JSON_VALUE(r.row, '$.__col_3')`. This happens **before** `sql_guard`, and the ordering is the safety property, not a preference: a JSONPath to a key that does not exist doesn't fail in BigQuery, it returns NULL. A missed translation would pass the dry run, execute, and yield a silently all-NULL aggregate — a wrong number with nothing anywhere saying so. `test_sql_alias_ordering.py` asserts this on the guard's recorded input, because a comment cannot enforce an ordering.

Translation is **per document**, resolved from the ids the query inlines. If two inlined documents give the same recovered name different columns — or one publishes a real `Total` while another recovers one — the tool **refuses** with a `recovered_name_conflict` naming both, and never reaches the dry run. Same posture as the detector: a rejected query announces itself, a wrong column does not.

**Preamble exclusion.** `run_sql` appends `AND NOT (document_id = '<id>' AND row_index <= <k>)` per document with a known header row. Written per document rather than as a bare `row_index > k` so it is a tautology wherever it doesn't apply, which makes it safe to append to every arm of a per-document `UNION ALL` split. Applied only when every `WHERE` in the statement is a pure AND-chain; an `OR` (or unparseable SQL) sets `preamble_skipped` instead of guessing, since appending inside a disjunct would change what the query means.

Only aggregates need this — `sample_rows` still shows the top of the file, because seeing the preamble is how a person diagnoses a bad recovery.

Both passes are **span-based, not AST regeneration**, matching `sql_normalize`: sqlglot is used here only to inspect shape. Its generator reformats untouched SQL, and the evidence rail would show the user SQL nobody wrote. Both report back to the model through `normalizations` (`recovered_names_resolved`, `preamble_rows_excluded`).

This module also owns `extract_json_path_columns` and `extract_inlined_document_ids` — the doc/column pairing check, the derivation builder, and the alias pass all read the same strings rather than growing second parsers that could disagree.

Tests: `test_sql_alias_translation.py`, `test_sql_preamble_exclusion.py`, `test_sql_alias_ordering.py`.

### Measuring it (`semantic-enrich header-recovery-report`)

`core/header_recovery_report.py` is pure — detector over already-read documents → report dict. `core/header_recovery_scan.py` is the warehouse half. Splitting them keeps the measurement testable without BigQuery.

**Cost drives the design.** The affected population is ~5,307 documents across 791 packages, and `raw.rows` is clustered on `document_id`, so a full pass dry-runs at ~82 GB. The scan therefore **dry-runs first and halves the document list until it fits `--max-bytes`** (default 10 GB), then reports `documents_scanned` alongside `sampled_from_documents`. A recovery rate over a sample reported as if it were the whole corpus is a lie, so the share fields are named `unnamed_share_scanned_*` rather than `corpus_*`.

`decline_reasons` is the field that pays for the next iteration, and `decline_reason_classes` splits it three ways: `config_fixable` (a wider scan window would fix it), `no_header_present` (the stored rows contain no header — no amount of tuning recovers that), and `detector_declined` (a header exists and the detector refused it — the only bucket worth tuning against).

**The gate is precision, and it is not automatable.** `GATE` carries `wrong_names_max: 0` — zero, not a percentage, because one wrong name in fifty implies ~2% of a 5k-document corpus carries a confidently wrong column that nothing downstream catches. The report ships 50 recovered documents with the rows either side of each header so review is a reading task, and `gate_result.wrong_names_verdict` starts at `pending_human_review` rather than inventing a pass. `recovery_rate_min: 0.3` is the soft half — below it, read the decline reasons before shipping rather than after. The report also carries `recovery_rate_where_a_header_exists`, the same count over documents that have a header to find at all: roughly half the affected corpus holds no header in its stored rows, and scoring against a denominator that includes those understates the detector. It is reported alongside the headline rate, never instead of it — the gate is still scored against `recovery_rate`, and a test pins that.

`agent_header_recovery` is **on**. It is boolean rather than `log`/`act` unlike every other gate here, because recovery has no useful in-turn shadow mode: computing names and not showing them changes nothing observable. The offline report is the evidence instead, and it covers hundreds of documents rather than whatever a live run happens to touch. It went on when the precision gate passed — 50 recovered documents read by hand, **zero wrong names**. The recall floor was *not* met on the headline number (0.2885 against 0.30), which is recorded rather than smoothed over: roughly half the affected corpus has no header in its stored rows at all, and recovery over the documents that do have one is 0.4688. **Rollback is one env var — `WHENRICH_AGENT_HEADER_RECOVERY=false`** — after which there are no recovered names on state, so the payload and the SQL path both revert by construction.

**Re-enriching `semantic.columns` with recovered names is deliberately deferred**, and that is the decision rather than an omission. It would improve column-level retrieval, but it converts a reversible config flip into a warehouse backfill, and package-level and document-level column sets already diverge — writing recovered names into a package-level table would deepen that rather than fix it. Revisit once the report shows a stable rate across two runs and the flag has been on long enough to surface complaints.

Tests: `test_header_recovery_report.py`, `test_header_recovery_gate.py`. Reports land in `eval/reports/` (gitignored).

## How the library API is used

```py
gen_model = load_generation_model()
for pkg in packages:
    summary = generate_json(prompt(pkg), DatasetSchema, model=gen_model)
    ...

del gen_model
torch.cuda.empty_cache()

emb_model = load_embedding_model()
for batch in batched(texts, 128):
    vecs = embed_batch(batch, model=emb_model)
    ...
```

The `del` + `empty_cache()` between passes frees the generation-model VRAM so the embedder has room to load. The CLI's `datasets-generate` and `datasets-embed` are separate processes — process exit handles the VRAM release implicitly.

## Tests

Unit tests stub the model boundaries — `outlines.from_transformers`, the wrapped model's `__call__`, and `sentence_transformers.SentenceTransformer.encode` — so no real model loads happen in CI:

```sh
cd services/semantic-enrich
pytest                        # or `uv run pytest`
ruff check src tests
mypy src
lint-imports                  # layered-architecture contract
```

Integration tests use a `FakeBqClient` and deterministic stand-ins for `generate_json` / `embed_batch`, so the full extract/generate/embed/load flow exercises end-to-end without a GPU or a BQ project.

Real model loads happen on the GPU box via `semantic-enrich smoke-test --write-lock` (4.3) and the live smoke ladder above (4.4).
