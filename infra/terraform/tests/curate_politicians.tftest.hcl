# Pins the politician-profile tables, job and schedule.
#   GOOGLE_OAUTH_ACCESS_TOKEN=fake terraform test

variables {
  gcp_project_id = "maplequery-test"
  admin_users    = ["alice@example.com"]
}

run "profile_tables_live_in_curated" {
  command = plan

  assert {
    condition = alltrue([
      for t in [
        google_bigquery_table.curated_politicians,
        google_bigquery_table.curated_politician_names,
        google_bigquery_table.curated_office_terms,
        google_bigquery_table.curated_politician_records,
        google_bigquery_table.curated_source_coverage,
      ] : t.dataset_id == "curated" && t.deletion_protection == true
    ])
    error_message = "Profile tables live in curated and are deletion-protected."
  }

  assert {
    condition     = google_bigquery_table.curated_politician_records.clustering == tolist(["person_id", "category"])
    error_message = "politician_records clusters on (person_id, category): the agent reads one person's category."
  }

  assert {
    condition     = strcontains(google_bigquery_table.curated_politician_records.schema, "\"source_url\"")
    error_message = "Every record carries a source_url."
  }
}

run "weekly_job_runs_as_sa_curate" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_job.curate_politicians.template[0].template[0].service_account == google_service_account.curate.email
    error_message = "The profile job runs as sa-curate."
  }

  assert {
    condition     = google_cloud_run_v2_job.curate_politicians.template[0].template[0].containers[0].args == tolist(["politicians"])
    error_message = "The job runs `curate politicians`."
  }

  assert {
    condition     = google_cloud_scheduler_job.curate_politicians_weekly.schedule == "0 10 * * 1" && google_cloud_scheduler_job.curate_politicians_weekly.time_zone == "America/Toronto"
    error_message = "Weekly, Monday 10:00 Toronto (provincial hosts degrade overnight)."
  }

  assert {
    condition     = google_cloud_scheduler_job.curate_politicians_weekly.http_target[0].oauth_token[0].service_account_email == google_service_account.curate.email
    error_message = "Scheduler invokes the job as sa-curate."
  }
}

run "archive_write_scoped_to_politicians_prefix" {
  command = plan

  assert {
    condition     = strcontains(google_storage_bucket_iam_member.curate_politicians_archive_writer.condition[0].expression, "/objects/politicians/")
    error_message = "sa-curate may only create objects under politicians/."
  }
}
