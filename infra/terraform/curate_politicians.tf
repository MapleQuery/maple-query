# Politician profiles: the PM and the 13 premiers.
# Design: docs/design/politician-profiles.md. Code: services/curate
# (`curate politicians`), sources in services/curate/sources/politicians/.
#
# NOTE: Terraform has no state for this project (local backend, never
# kept), so these resources were CREATED by the idempotent mirror script
# infra/scripts/apply_stream_c.sh, not by `terraform apply`. Keep the two
# in step: tests/curate_politicians.tftest.hcl pins the shape here.

variable "curate_image" {
  description = "curate job image. Placeholder keeps plan-mode tests offline; the job is updated with `gcloud run jobs update --image` after each build."
  type        = string
  default     = "us-central1-docker.pkg.dev/PROJECT_ID/curate/curate:placeholder"
}

variable "curate_politicians_schedule" {
  description = "Cron (America/Toronto) for the weekly profile refresh. Monday mid-morning: provincial hosts degrade overnight."
  type        = string
  default     = "0 10 * * 1"
}

# ── Tables (schemas shared with services/curate/src/curate/types.py) ──

resource "google_bigquery_table" "curated_politicians" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.curated.dataset_id
  table_id            = "politicians"
  description         = "PM + premiers in office, from the checked-in roster (verified against an official page every run). Key: person_id."
  deletion_protection = true
  clustering          = ["person_id"]
  schema              = file("${path.module}/schemas/curated_politicians.json")
}

resource "google_bigquery_table" "curated_politician_names" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.curated.dataset_id
  table_id            = "politician_names"
  description         = "Exact per-source spellings of each politician's name (never fuzzy). Key: (person_id, source_key, name_raw)."
  deletion_protection = true
  clustering          = ["person_id"]
  schema              = file("${path.module}/schemas/curated_politician_names.json")
}

resource "google_bigquery_table" "curated_office_terms" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.curated.dataset_id
  table_id            = "office_terms"
  description         = "Office terms per politician (premier/PM vs member). Key: term_id."
  deletion_protection = true
  clustering          = ["person_id"]
  schema              = file("${path.module}/schemas/curated_office_terms.json")
}

resource "google_bigquery_table" "curated_politician_records" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.curated.dataset_id
  table_id            = "politician_records"
  description         = "One long table of cited government records per politician (expenses, contracts, votes, bills, contribution totals, ethics). Every row has a government source_url. Key: record_id."
  deletion_protection = true
  clustering          = ["person_id", "category"]
  schema              = file("${path.module}/schemas/curated_politician_records.json")
}

resource "google_bigquery_table" "curated_source_coverage" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.curated.dataset_id
  table_id            = "source_coverage"
  description         = "Per person x category x source: ingested / not_published / blocked / pending / stale / error, with the reason. Key: (person_id, category, source_key)."
  deletion_protection = true
  clustering          = ["person_id"]
  schema              = file("${path.module}/schemas/curated_source_coverage.json")
}

# ── Raw-file archive: gs://maplequery-raw/politicians/<source_key>/<sha256> ──

resource "google_storage_bucket_iam_member" "curate_politicians_archive_writer" {
  bucket = google_storage_bucket.raw.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.curate.email}"

  condition {
    title       = "politicians prefix only"
    description = "curate archives fetched government files content-addressed under politicians/."
    expression  = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.raw.name}/objects/politicians/\")"
  }
}

resource "google_storage_bucket_iam_member" "curate_politicians_archive_reader" {
  bucket = google_storage_bucket.raw.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.curate.email}"

  condition {
    title       = "politicians prefix read"
    description = "Existence check before archiving (content-addressed, so a re-run writes nothing)."
    expression  = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.raw.name}/objects/politicians/\")"
  }
}

# ── Image repo ──

resource "google_artifact_registry_repository" "curate" {
  project       = var.gcp_project_id
  location      = "us-central1"
  repository_id = "curate"
  description   = "curate (Normalize, M3) job images."
  format        = "DOCKER"

  labels = {
    component  = "curate"
    managed_by = "terraform"
  }
}

resource "google_artifact_registry_repository_iam_member" "curate_puller" {
  project    = var.gcp_project_id
  location   = google_artifact_registry_repository.curate.location
  repository = google_artifact_registry_repository.curate.repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.curate.email}"
}

# ── Weekly job ──

resource "google_cloud_run_v2_job" "curate_politicians" {
  project  = var.gcp_project_id
  name     = "curate-politicians"
  location = "us-central1"

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account = google_service_account.curate.email
      timeout         = "3600s"
      max_retries     = 1

      containers {
        image = var.curate_image
        args  = ["politicians"]

        env {
          name  = "CURATE_GCP_PROJECT_ID"
          value = var.gcp_project_id
        }

        resources {
          limits = {
            cpu    = "1"
            memory = "2Gi"
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].template[0].containers[0].image]
  }
}

resource "google_cloud_run_v2_job_iam_member" "curate_politicians_invoker" {
  project  = var.gcp_project_id
  location = google_cloud_run_v2_job.curate_politicians.location
  name     = google_cloud_run_v2_job.curate_politicians.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.curate.email}"
}

# Cloud Scheduler needs cloudscheduler.googleapis.com enabled (operators
# enable APIs by hand in this project; apply_stream_c.sh does it).
resource "google_cloud_scheduler_job" "curate_politicians_weekly" {
  project     = var.gcp_project_id
  region      = "us-central1"
  name        = "curate-politicians-weekly"
  description = "Weekly refresh of the PM + premier profiles (curate politicians)."
  schedule    = var.curate_politicians_schedule
  time_zone   = "America/Toronto"

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.gcp_project_id}/locations/us-central1/jobs/${google_cloud_run_v2_job.curate_politicians.name}:run"

    oauth_token {
      service_account_email = google_service_account.curate.email
    }
  }

  retry_config {
    retry_count = 1
  }
}
