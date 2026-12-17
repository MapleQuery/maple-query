# Pins the facts-load (stream B) infra. Plan-mode, offline:
#   GOOGLE_OAUTH_ACCESS_TOKEN=fake terraform test

variables {
  gcp_project_id = "maplequery-test"
  admin_users    = ["alice@example.com"]
}

run "facts_tables_shape" {
  command = plan

  assert {
    condition     = google_bigquery_dataset.facts.location == "northamerica-northeast1"
    error_message = "facts lives with raw/semantic in northamerica-northeast1."
  }

  assert {
    condition     = toset(keys(google_bigquery_table.facts)) == toset(["grants", "contracts", "travel", "hospitality"])
    error_message = "facts mirrors exactly the four proactive-disclosure tables."
  }

  assert {
    condition     = alltrue([for t in google_bigquery_table.facts : t.deletion_protection && t.clustering[0] == "owner_org" && t.clustering[1] == "fiscal_year"])
    error_message = "Every facts table is deletion-protected and clusters on (owner_org, fiscal_year, ...)."
  }

  assert {
    condition     = google_bigquery_table.facts_load_manifest.table_id == "load_manifest"
    error_message = "Loads are recorded in facts.load_manifest."
  }

  assert {
    condition     = google_bigquery_dataset.facts_staging.default_table_expiration_ms == 259200000
    error_message = "Staging tables expire after 3 days."
  }
}

run "facts_bucket_ttl" {
  command = plan

  assert {
    condition     = google_storage_bucket.facts.public_access_prevention == "enforced" && google_storage_bucket.facts.uniform_bucket_level_access
    error_message = "facts bucket is private with uniform access."
  }

  assert {
    condition     = one(flatten([for r in google_storage_bucket.facts.lifecycle_rule : [for c in r.condition : c.age]])) == 14
    error_message = "Source bytes and shards are deleted after 14 days."
  }
}

run "facts_identity_scoped" {
  command = plan

  assert {
    condition     = google_bigquery_dataset_iam_member.agent_service_facts_viewer.role == "roles/bigquery.dataViewer"
    error_message = "The agent reads facts.* and never writes it."
  }

  assert {
    condition     = google_bigquery_dataset_iam_member.facts_load_facts_editor.dataset_id == "facts" && google_bigquery_dataset_iam_member.facts_load_staging_editor.dataset_id == "facts_staging"
    error_message = "sa-facts-load edits facts and facts_staging only."
  }

  assert {
    condition     = google_cloud_run_v2_job_iam_member.facts_scheduler_invoker.role == "roles/run.invoker"
    error_message = "The scheduler SA can only start the job."
  }
}

run "facts_job_nightly" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_job.facts_load.location == "northamerica-northeast1" && google_cloud_run_v2_job.facts_load.deletion_protection
    error_message = "facts-load job runs next to BigQuery and is deletion-protected."
  }

  assert {
    condition     = google_cloud_scheduler_job.facts_load_nightly.schedule == "0 6 * * *" && google_cloud_scheduler_job.facts_load_nightly.time_zone == "America/Toronto"
    error_message = "facts-load runs nightly at 06:00 Toronto."
  }

  assert {
    condition     = one(google_cloud_scheduler_job.facts_load_nightly.http_target[*].http_method) == "POST"
    error_message = "Scheduler POSTs the Cloud Run Admin API jobs:run endpoint."
  }
}

run "statcan_title_index" {
  command = plan

  assert {
    condition     = google_bigquery_table.semantic_statcan_cubes.dataset_id == "semantic" && google_bigquery_table.semantic_statcan_cubes.table_id == "statcan_cubes"
    error_message = "StatCan title embeddings live in semantic.statcan_cubes (the agent already reads semantic.*)."
  }
}
