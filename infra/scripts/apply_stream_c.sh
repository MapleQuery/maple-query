#!/usr/bin/env bash
# Create the politician-profile infrastructure (mirror of
# infra/terraform/curate_politicians.tf plus the sa-curate parts of
# infra/terraform/curate.tf it depends on).
#
# Why a script: Terraform has no state for this project, so `terraform
# apply` would try to recreate production. This script is
# create-if-missing for every resource: safe to run twice (the second run
# changes nothing). Keep it in step with the .tf files.
#
# Usage:
#   infra/scripts/apply_stream_c.sh                 # tables, SA, IAM, repo, APIs
#   IMAGE=us-central1-docker.pkg.dev/maplequery/curate/curate:<tag> \
#     infra/scripts/apply_stream_c.sh               # ... plus the job + weekly schedule
set -euo pipefail

PROJECT="${PROJECT:-maplequery}"
BQ_LOCATION="northamerica-northeast1"
RUN_REGION="us-central1"
DATASET="curated"
BUCKET="maplequery-raw"
SA_NAME="sa-curate"
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
AGENT_SA="sa-agent-service@${PROJECT}.iam.gserviceaccount.com"
JOB="curate-politicians"
SCHEDULE="${SCHEDULE:-0 10 * * 1}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCHEMAS="${ROOT}/infra/terraform/schemas"

say() { printf '\n== %s\n' "$*"; }

say "APIs"
gcloud services enable cloudscheduler.googleapis.com run.googleapis.com artifactregistry.googleapis.com \
  --project="$PROJECT" --quiet

say "Service account ${SA}"
if ! gcloud iam service-accounts describe "$SA" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" --project="$PROJECT" \
    --display-name="MapleQuery curate (Normalize, M3)" \
    --description="Builds curated.* from government sources. Writes the curated dataset only."
fi

say "Tables in ${PROJECT}:${DATASET}"
make_table() { # name schema_file clustering description
  local name="$1" schema="$2" clustering="$3" desc="$4"
  if bq --project_id="$PROJECT" show --format=none "${PROJECT}:${DATASET}.${name}" >/dev/null 2>&1; then
    echo "exists: ${DATASET}.${name}"
  else
    bq --project_id="$PROJECT" --location="$BQ_LOCATION" mk --table \
      --description="$desc" --clustering_fields="$clustering" \
      "${PROJECT}:${DATASET}.${name}" "${SCHEMAS}/${schema}"
  fi
}
make_table politicians curated_politicians.json person_id \
  "PM + premiers in office, from the checked-in roster (verified against an official page every run). Key: person_id."
make_table politician_names curated_politician_names.json person_id \
  "Exact per-source spellings of each politician's name (never fuzzy). Key: (person_id, source_key, name_raw)."
make_table office_terms curated_office_terms.json person_id \
  "Office terms per politician (premier/PM vs member). Key: term_id."
make_table politician_records curated_politician_records.json person_id,category \
  "One long table of cited government records per politician. Every row has a government source_url. Key: record_id."
make_table source_coverage curated_source_coverage.json person_id \
  "Per person x category x source: ingested / not_published / blocked / pending / stale / error, with the reason."

say "IAM"
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:${SA}" \
  --role="roles/bigquery.jobUser" --condition=None --quiet >/dev/null
# Dataset-level grants through the dataset's access list (what
# google_bigquery_dataset_iam_member does; `bq add-iam-policy-binding` on
# datasets needs allowlisting). Adds an entry only when it is missing.
grant_dataset() { # role email
  local tmp; tmp="$(mktemp)"
  bq --project_id="$PROJECT" show --format=prettyjson "${PROJECT}:${DATASET}" >"$tmp"
  if python3 - "$tmp" "$1" "$2" <<'PY'
import json, sys
path, role, email = sys.argv[1:]
d = json.load(open(path))
legacy = {"roles/bigquery.dataEditor": "WRITER", "roles/bigquery.dataViewer": "READER"}[role]
have = any(a.get("userByEmail") == email and a.get("role") in (role, legacy) for a in d.get("access", []))
if have:
    sys.exit(1)
d["access"].append({"role": role, "userByEmail": email})
json.dump({"access": d["access"]}, open(path, "w"))
PY
  then
    bq --project_id="$PROJECT" update --source "$tmp" "${PROJECT}:${DATASET}" >/dev/null
    echo "granted ${1} on ${DATASET} to ${2}"
  else
    echo "exists: ${1} on ${DATASET} for ${2}"
  fi
  rm -f "$tmp"
}
grant_dataset roles/bigquery.dataEditor "$SA"
grant_dataset roles/bigquery.dataViewer "$AGENT_SA"
for role in roles/storage.objectCreator roles/storage.objectViewer; do
  gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" --member="serviceAccount:${SA}" --role="$role" \
    --condition="title=politicians prefix,expression=resource.name.startsWith(\"projects/_/buckets/${BUCKET}/objects/politicians/\")" \
    --quiet >/dev/null
done

say "Artifact Registry repo curate"
if ! gcloud artifacts repositories describe curate --location="$RUN_REGION" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud artifacts repositories create curate --repository-format=docker --location="$RUN_REGION" \
    --project="$PROJECT" --description="curate (Normalize, M3) job images." --labels=component=curate
fi
gcloud artifacts repositories add-iam-policy-binding curate --location="$RUN_REGION" --project="$PROJECT" \
  --member="serviceAccount:${SA}" --role="roles/artifactregistry.reader" --quiet >/dev/null

if [[ -z "${IMAGE:-}" ]]; then
  say "IMAGE not set: skipping the Cloud Run job and the schedule"
  exit 0
fi

say "Cloud Run job ${JOB}"
if gcloud run jobs describe "$JOB" --region="$RUN_REGION" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud run jobs update "$JOB" --region="$RUN_REGION" --project="$PROJECT" --image="$IMAGE" --quiet
else
  gcloud run jobs create "$JOB" --region="$RUN_REGION" --project="$PROJECT" --image="$IMAGE" \
    --service-account="$SA" --args=politicians --set-env-vars="CURATE_GCP_PROJECT_ID=${PROJECT}" \
    --task-timeout=3600s --max-retries=1 --cpu=1 --memory=2Gi --tasks=1 --parallelism=1 --quiet
fi
gcloud run jobs add-iam-policy-binding "$JOB" --region="$RUN_REGION" --project="$PROJECT" \
  --member="serviceAccount:${SA}" --role="roles/run.invoker" --quiet >/dev/null

say "Weekly schedule"
URI="https://run.googleapis.com/v2/projects/${PROJECT}/locations/${RUN_REGION}/jobs/${JOB}:run"
if gcloud scheduler jobs describe curate-politicians-weekly --location="$RUN_REGION" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud scheduler jobs update http curate-politicians-weekly --location="$RUN_REGION" --project="$PROJECT" \
    --schedule="$SCHEDULE" --time-zone="America/Toronto" --uri="$URI" --http-method=POST \
    --oauth-service-account-email="$SA" --max-retry-attempts=1 --quiet
else
  gcloud scheduler jobs create http curate-politicians-weekly --location="$RUN_REGION" --project="$PROJECT" \
    --schedule="$SCHEDULE" --time-zone="America/Toronto" --uri="$URI" --http-method=POST \
    --oauth-service-account-email="$SA" --max-retry-attempts=1 \
    --description="Weekly refresh of the PM + premier profiles (curate politicians)." --quiet
fi
say "done"
