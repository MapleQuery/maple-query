#!/usr/bin/env bash
# Create the facts-load infrastructure (mirror of infra/terraform/facts.tf).
#
# Terraform has no state for this project, so `terraform apply` would try
# to recreate production. This script creates each resource only if it is
# missing and re-applies settings that are safe to re-apply, so running
# it twice gives the same result. Keep it in step with facts.tf.
#
# Usage (repo root):
#   infra/scripts/apply_stream_b.sh            # infra only, keeps the job's current image
#   infra/scripts/apply_stream_b.sh --build    # also build + push an image from HEAD and point the job at it
set -euo pipefail

PROJECT="${GCP_PROJECT_ID:-maplequery}"
REGION="northamerica-northeast1"
BUCKET="maplequery-facts"
SA="sa-facts-load@${PROJECT}.iam.gserviceaccount.com"
SCHED_SA="sa-facts-scheduler@${PROJECT}.iam.gserviceaccount.com"
AGENT_SA="sa-agent-service@${PROJECT}.iam.gserviceaccount.com"
REPO="${REGION}-docker.pkg.dev/${PROJECT}/facts-load/facts-load"
SCHEMAS="infra/terraform/schemas"
BUILD=0
[[ "${1:-}" == "--build" ]] && BUILD=1

cd "$(git rev-parse --show-toplevel)"
say() { printf '\n== %s\n' "$*"; }
bqq() { bq --project_id="$PROJECT" --location="$REGION" "$@" 2>/dev/null; }

say "APIs"
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com \
  artifactregistry.googleapis.com cloudbuild.googleapis.com --project="$PROJECT"

say "BigQuery datasets"
bqq show "${PROJECT}:facts" >/dev/null ||
  bqq mk --dataset --location="$REGION" \
    --description="Typed, complete mirrors of high-value government tables, reloaded whole and reconciled to the publisher's row count (services/facts-load). load_manifest records every load." \
    --label=env:prod --label=component:facts-load --label=layer:facts --label=managed_by:terraform \
    "${PROJECT}:facts"
bqq show "${PROJECT}:facts_staging" >/dev/null ||
  bqq mk --dataset --location="$REGION" --default_table_expiration=259200 \
    --description="facts-load staging tables (one per run and table). Tables expire after 3 days; never read by the agent." \
    --label=env:prod --label=component:facts-load --label=layer:facts --label=managed_by:terraform \
    "${PROJECT}:facts_staging"

say "BigQuery tables"
mktable() { # name clustering description
  local t="$1" cl="$2" desc="$3"
  if bqq show "${PROJECT}:facts.${t}" >/dev/null; then
    # Adding columns is the only schema change bq allows in place.
    bqq update --schema="${SCHEMAS}/facts_${t}.json" "${PROJECT}:facts.${t}" >/dev/null
  else
    bqq mk --table --clustering_fields="$cl" --description="$desc" \
      --schema="${SCHEMAS}/facts_${t}.json" "${PROJECT}:facts.${t}"
  fi
}
mktable grants owner_org,fiscal_year,recipient_key "Proactive Disclosure - Grants and Contributions (open.canada.ca 1d15a62f), typed, one row per published row. Sum agreement_value WHERE is_latest_amendment."
mktable contracts owner_org,fiscal_year,vendor_key "Proactive Publication - Contracts over \$10,000 (open.canada.ca fac950c0), typed. contract_value is awarded value, not payments; sum WHERE is_latest_amendment."
mktable travel owner_org,fiscal_year,name_key "Proactive Disclosure - Travel Expenses (open.canada.ca 8282db2a), typed."
mktable hospitality owner_org,fiscal_year,name_key "Proactive Disclosure - Hospitality Expenses (open.canada.ca 7b301f1a), typed."
if bqq show "${PROJECT}:facts.load_manifest" >/dev/null; then
  bqq update --schema="${SCHEMAS}/facts_load_manifest.json" "${PROJECT}:facts.load_manifest" >/dev/null
else
  bqq mk --table --clustering_fields=table_name,status \
    --description="One row per table per facts-load run: status (live, unchanged, quarantined, failed), named reason, publisher vs loaded row counts, as-of." \
    --schema="${SCHEMAS}/facts_load_manifest.json" "${PROJECT}:facts.load_manifest"
fi

# StatCan title embeddings (rebuilt whole by build_statcan_index.py).
if bqq show "${PROJECT}:semantic.statcan_cubes" >/dev/null; then
  bqq update --schema="${SCHEMAS}/semantic_statcan_cubes.json" "${PROJECT}:semantic.statcan_cubes" >/dev/null
else
  bqq mk --table \
    --description="One row per StatCan table: title and its text-embedding-3-small vector, for search_statcan_tables. Rebuilt whole by scripts/build_statcan_index.py." \
    --schema="${SCHEMAS}/semantic_statcan_cubes.json" "${PROJECT}:semantic.statcan_cubes"
fi

say "Bucket"
gcloud storage buckets describe "gs://${BUCKET}" --project="$PROJECT" >/dev/null 2>&1 ||
  gcloud storage buckets create "gs://${BUCKET}" --project="$PROJECT" --location="$REGION" \
    --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=0
LIFECYCLE="$(mktemp)"
echo '{"rule":[{"action":{"type":"Delete"},"condition":{"age":14}}]}' >"$LIFECYCLE"
gcloud storage buckets update "gs://${BUCKET}" --project="$PROJECT" --lifecycle-file="$LIFECYCLE" \
  --update-labels=env=prod,component=facts-load,managed_by=terraform >/dev/null
rm -f "$LIFECYCLE"

say "Service accounts"
gcloud iam service-accounts describe "$SA" --project="$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create sa-facts-load --project="$PROJECT" \
    --display-name="MapleQuery facts-load" \
    --description="Runs the facts-load Cloud Run Job: writes facts.* and facts_staging.*, and its own bucket."
gcloud iam service-accounts describe "$SCHED_SA" --project="$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create sa-facts-scheduler --project="$PROJECT" \
    --display-name="MapleQuery facts-load scheduler" \
    --description="Cloud Scheduler identity that starts the facts-load job. Can run that job and nothing else."

say "IAM"
# Dataset IAM (bq add-iam-policy-binding needs allowlisting): add an
# access entry unless it is already there. WRITER = dataEditor,
# READER = dataViewer.
grant_dataset() { # dataset email WRITER|READER
  local ds="$1" email="$2" role="$3" tmp
  tmp="$(mktemp)"
  bqq show --format=prettyjson "${PROJECT}:${ds}" >"$tmp"
  if python3 -I - "$tmp" "$email" "$role" <<'PY'
import json, sys
path, email, role = sys.argv[1:]
d = json.load(open(path))
access = d.get("access", [])
if any(a.get("userByEmail") == email and a.get("role") == role for a in access):
    sys.exit(1)
access.append({"role": role, "userByEmail": email})
json.dump({"access": access}, open(path, "w"))
PY
  then
    bqq update --source="$tmp" "${PROJECT}:${ds}" >/dev/null
    echo "granted ${role} on ${ds} to ${email}"
  fi
  rm -f "$tmp"
}
grant_dataset facts "$SA" WRITER
grant_dataset facts_staging "$SA" WRITER
grant_dataset facts "$AGENT_SA" READER
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:${SA}" \
  --role=roles/bigquery.jobUser --condition=None >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" --member="serviceAccount:${SA}" \
  --role=roles/storage.objectAdmin >/dev/null

say "Artifact Registry"
gcloud artifacts repositories describe facts-load --project="$PROJECT" --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create facts-load --project="$PROJECT" --location="$REGION" \
    --repository-format=docker --description="MapleQuery facts-load job images." \
    --labels=component=facts-load,managed_by=terraform

IMAGE=""
if [[ $BUILD == 1 ]]; then
  IMAGE="${REPO}:$(git rev-parse --short=12 HEAD)"
  say "Build ${IMAGE}"
  gcloud builds submit --project="$PROJECT" --region="$REGION" \
    --config=services/facts-load/cloudbuild.yaml --substitutions=_IMAGE="$IMAGE" .
fi

say "Cloud Run job"
if gcloud run jobs describe facts-load --project="$PROJECT" --region="$REGION" >/dev/null 2>&1; then
  ARGS=(update facts-load)
  [[ -n $IMAGE ]] && ARGS+=(--image="$IMAGE")
else
  [[ -n $IMAGE ]] || { echo "facts-load job does not exist yet: run with --build" >&2; exit 1; }
  ARGS=(create facts-load --image="$IMAGE")
fi
gcloud run jobs "${ARGS[@]}" --project="$PROJECT" --region="$REGION" \
  --service-account="$SA" --tasks=1 --max-retries=1 --task-timeout=10800s \
  --cpu=2 --memory=4Gi --args=run --set-env-vars="FACTS_GCP_PROJECT_ID=${PROJECT}"
# Deletion protection is not settable from gcloud; facts.tf declares it.
gcloud run jobs add-iam-policy-binding facts-load --project="$PROJECT" --region="$REGION" \
  --member="serviceAccount:${SCHED_SA}" --role=roles/run.invoker >/dev/null

say "Scheduler"
URI="https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/facts-load:run"
SCHED=(--project="$PROJECT" --location="$REGION" --schedule="0 6 * * *" --time-zone="America/Toronto"
  --uri="$URI" --http-method=POST --oauth-service-account-email="$SCHED_SA" --max-retry-attempts=1
  --description="Starts the facts-load Cloud Run Job once a night.")
if gcloud scheduler jobs describe facts-load-nightly --project="$PROJECT" --location="$REGION" >/dev/null 2>&1; then
  gcloud scheduler jobs update http facts-load-nightly "${SCHED[@]}" >/dev/null
else
  gcloud scheduler jobs create http facts-load-nightly "${SCHED[@]}"
fi

say "done"
