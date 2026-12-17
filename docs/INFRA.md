# Infrastructure

GCP project `maplequery`. Cloud Run (agent-service in `us-central1`;
jobs `facts-load` in `northamerica-northeast1`, `curate-politicians` in
`us-central1`), BigQuery (`raw`, `semantic`, `facts`, `facts_staging`,
`curated`), GCS (`maplequery-raw`, `maplequery-facts`), Secret Manager,
Cloud Scheduler.

## Terraform declares; scripts create

**Terraform has no state backend and has never been applied with state.**
`main.tf` uses the local backend, and no state file exists. Running
`terraform apply` against `maplequery` would try to create every resource
again, and they all already exist. Don't run it.

How infra changes are made:

1. Declare the resource in `infra/terraform/*.tf` and cover it in
   `infra/terraform/tests/*.tftest.hcl`. Tests run in plan mode with no GCP
   calls: `GOOGLE_OAUTH_ACCESS_TOKEN=fake terraform -chdir=infra/terraform test`.
2. Create it with an idempotent script in `infra/scripts/` that creates
   each resource only if it is missing, so running it twice changes
   nothing. Keep the script in step with the `.tf` file.

| Script | Creates | Declared in |
|---|---|---|
| `infra/scripts/apply_stream_b.sh [--build]` | `facts`, `facts_staging`, `facts.*`, `semantic.statcan_cubes`, `gs://maplequery-facts`, SAs, the `facts-load` job and its nightly schedule | `facts.tf` |
| `infra/scripts/apply_stream_c.sh` (`IMAGE=…` adds the job) | the five politician-profile tables, `sa-curate`, IAM, the `curate-politicians` job and its weekly schedule | `curate_politicians.tf`, `curate.tf` |

The older resources (bucket, `raw`, `semantic`, agent-service, CI
identity) predate the scripts. Their `.tf` files describe them, but no
script creates them; change them with targeted `gcloud` / `bq` commands
and update the `.tf` to match.

## Deploys

- **agent-service:** on push to `main`, `.github/workflows/deploy-agent-service.yml`
  runs the tests, builds the image, updates the service, then runs
  `update-traffic --to-latest`. Branch testing on a tagged no-traffic
  revision is covered in [EVAL.md](EVAL.md#testing-a-branch-on-cloud-run).
- **Jobs:** `apply_stream_b.sh --build` (facts-load); for curate, run
  `apply_stream_c.sh` with `IMAGE=` set to an image whose Cloud Build has
  succeeded.
- **Web:** Vercel ([web](services/web.md)).

## Schedules

| Job | When (America/Toronto) | Writes |
|---|---|---|
| `facts-load-nightly` → `facts-load` | daily 06:00 | `facts.*` |
| `curate-politicians-weekly` → `curate-politicians` | Mondays 10:00 | `curated.politicians` … `source_coverage` |
