# facts-load: typed mirrors of the four federal proactive-disclosure
# tables, fully reloaded nightly and reconciled to the publisher's row
# count. Service: services/facts-load. Doc: docs/services/facts-load.md.
#
# No Terraform state exists for this project, so these resources were
# created by infra/scripts/apply_stream_b.sh (gcloud/bq, create-if-
# missing), which mirrors this file. Keep the two in step; the tests in
# tests/facts.tftest.hcl pin the shape.

variable "facts_load_image" {
  description = "facts-load container image. Deploys update the job image with `gcloud run jobs update`; Terraform ignores the drift."
  type        = string
  default     = "northamerica-northeast1-docker.pkg.dev/PROJECT_ID/facts-load/facts-load:placeholder"
}

locals {
  facts_tables = {
    grants      = { clustering = ["owner_org", "fiscal_year", "recipient_key"], description = "Proactive Disclosure - Grants and Contributions (open.canada.ca 1d15a62f), typed, one row per published row. Sum agreement_value WHERE is_latest_amendment." }
    contracts   = { clustering = ["owner_org", "fiscal_year", "vendor_key"], description = "Proactive Publication - Contracts over $10,000 (open.canada.ca fac950c0), typed. contract_value is awarded value, not payments; sum WHERE is_latest_amendment." }
    travel      = { clustering = ["owner_org", "fiscal_year", "name_key"], description = "Proactive Disclosure - Travel Expenses (open.canada.ca 8282db2a), typed." }
    hospitality = { clustering = ["owner_org", "fiscal_year", "name_key"], description = "Proactive Disclosure - Hospitality Expenses (open.canada.ca 7b301f1a), typed." }
  }
}

resource "google_bigquery_dataset" "facts" {
  project                    = var.gcp_project_id
  dataset_id                 = "facts"
  location                   = var.gcp_region
  description                = "Typed, complete mirrors of high-value government tables, reloaded whole and reconciled to the publisher's row count (services/facts-load). load_manifest records every load."
  delete_contents_on_destroy = false

  labels = {
    env        = "prod"
    component  = "facts-load"
    layer      = "facts"
    managed_by = "terraform"
  }
}

resource "google_bigquery_dataset" "facts_staging" {
  project                     = var.gcp_project_id
  dataset_id                  = "facts_staging"
  location                    = var.gcp_region
  description                 = "facts-load staging tables (one per run and table). Tables expire after 3 days; never read by the agent."
  default_table_expiration_ms = 259200000
  delete_contents_on_destroy  = true

  labels = {
    env        = "prod"
    component  = "facts-load"
    layer      = "facts"
    managed_by = "terraform"
  }
}

resource "google_bigquery_table" "facts" {
  for_each            = local.facts_tables
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.facts.dataset_id
  table_id            = each.key
  description         = each.value.description
  deletion_protection = true
  clustering          = each.value.clustering
  schema              = file("${path.module}/schemas/facts_${each.key}.json")
}

resource "google_bigquery_table" "facts_load_manifest" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.facts.dataset_id
  table_id            = "load_manifest"
  description         = "One row per table per facts-load run: status (live, unchanged, quarantined, failed), named reason, publisher vs loaded row counts, as-of."
  deletion_protection = true
  clustering          = ["table_name", "status"]
  schema              = file("${path.module}/schemas/facts_load_manifest.json")
}

# ── Bucket: source bytes and staged shards, 14-day TTL ─────────────

resource "google_storage_bucket" "facts" {
  name                        = "maplequery-facts"
  project                     = var.gcp_project_id
  location                    = var.gcp_region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  soft_delete_policy {
    retention_duration_seconds = 0
  }

  lifecycle_rule {
    condition {
      age = 14
    }
    action {
      type = "Delete"
    }
  }

  labels = {
    env        = "prod"
    component  = "facts-load"
    managed_by = "terraform"
  }
}

# ── Identity ───────────────────────────────────────────────────────

resource "google_service_account" "facts_load" {
  project      = var.gcp_project_id
  account_id   = "sa-facts-load"
  display_name = "MapleQuery facts-load"
  description  = "Runs the facts-load Cloud Run Job: writes facts.* and facts_staging.*, and its own bucket."
}

resource "google_bigquery_dataset_iam_member" "facts_load_facts_editor" {
  project    = var.gcp_project_id
  dataset_id = google_bigquery_dataset.facts.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = "serviceAccount:${google_service_account.facts_load.email}"
}

resource "google_bigquery_dataset_iam_member" "facts_load_staging_editor" {
  project    = var.gcp_project_id
  dataset_id = google_bigquery_dataset.facts_staging.dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = "serviceAccount:${google_service_account.facts_load.email}"
}

resource "google_project_iam_member" "facts_load_job_user" {
  project = var.gcp_project_id
  role    = "roles/bigquery.jobUser"
  member  = "serviceAccount:${google_service_account.facts_load.email}"
}

resource "google_storage_bucket_iam_member" "facts_load_bucket_admin" {
  bucket = google_storage_bucket.facts.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.facts_load.email}"
}

# The agent reads facts.* (never writes it, never reads staging).
resource "google_bigquery_dataset_iam_member" "agent_service_facts_viewer" {
  project    = var.gcp_project_id
  dataset_id = google_bigquery_dataset.facts.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${google_service_account.agent_service.email}"
}

# ── Image registry ─────────────────────────────────────────────────

resource "google_artifact_registry_repository" "facts_load" {
  project       = var.gcp_project_id
  location      = var.gcp_region
  repository_id = "facts-load"
  description   = "MapleQuery facts-load job images."
  format        = "DOCKER"

  labels = {
    component  = "facts-load"
    managed_by = "terraform"
  }
}

# ── Job + nightly schedule ─────────────────────────────────────────

resource "google_cloud_run_v2_job" "facts_load" {
  project             = var.gcp_project_id
  name                = "facts-load"
  location            = var.gcp_region
  deletion_protection = true

  template {
    task_count = 1
    template {
      service_account = google_service_account.facts_load.email
      timeout         = "10800s"
      max_retries     = 1

      containers {
        image = var.facts_load_image
        args  = ["run"]

        resources {
          limits = {
            cpu    = "2"
            memory = "4Gi"
          }
        }

        env {
          name  = "FACTS_GCP_PROJECT_ID"
          value = var.gcp_project_id
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].template[0].containers[0].image, client, client_version]
  }
}

resource "google_service_account" "facts_scheduler" {
  project      = var.gcp_project_id
  account_id   = "sa-facts-scheduler"
  display_name = "MapleQuery facts-load scheduler"
  description  = "Cloud Scheduler identity that starts the facts-load job. Can run that job and nothing else."
}

resource "google_cloud_run_v2_job_iam_member" "facts_scheduler_invoker" {
  project  = var.gcp_project_id
  location = google_cloud_run_v2_job.facts_load.location
  name     = google_cloud_run_v2_job.facts_load.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.facts_scheduler.email}"
}

# 06:00 Toronto: after open.canada.ca rebuilds the bulk files (~02:00
# ET) and clear of its overnight slow window.
resource "google_cloud_scheduler_job" "facts_load_nightly" {
  project     = var.gcp_project_id
  region      = var.gcp_region
  name        = "facts-load-nightly"
  description = "Starts the facts-load Cloud Run Job once a night."
  schedule    = "0 6 * * *"
  time_zone   = "America/Toronto"

  retry_config {
    retry_count = 1
  }

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.gcp_project_id}/locations/${var.gcp_region}/jobs/${google_cloud_run_v2_job.facts_load.name}:run"

    oauth_token {
      service_account_email = google_service_account.facts_scheduler.email
    }
  }
}

# ── StatCan table-title embeddings (stream B search) ───────────────
# Written whole by services/semantic-enrich/scripts/build_statcan_index.py;
# read by search_statcan_tables (hybrid: keywords + VECTOR distance).

resource "google_bigquery_table" "semantic_statcan_cubes" {
  project             = var.gcp_project_id
  dataset_id          = google_bigquery_dataset.semantic.dataset_id
  table_id            = "statcan_cubes"
  description         = "One row per StatCan table: title and its text-embedding-3-small vector, for search_statcan_tables. Rebuilt whole by scripts/build_statcan_index.py."
  deletion_protection = false
  schema              = file("${path.module}/schemas/semantic_statcan_cubes.json")
}
