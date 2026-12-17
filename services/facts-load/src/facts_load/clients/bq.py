"""BigQuery surface for facts-load."""

from __future__ import annotations

from typing import Any

from google.cloud import bigquery


class BqClient:
    def __init__(self, *, project_id: str, location: str, maximum_bytes_billed: int) -> None:
        self.project_id = project_id
        self._client = bigquery.Client(project=project_id, location=location)
        self._location = location
        self._cap = maximum_bytes_billed

    def load_json(self, *, uris: list[str], table_id: str, schema: list[bigquery.SchemaField]) -> int:
        job = self._client.load_table_from_uri(
            uris,
            table_id,
            location=self._location,
            job_config=bigquery.LoadJobConfig(
                schema=schema,
                source_format=bigquery.SourceFormat.NEWLINE_DELIMITED_JSON,
                write_disposition=bigquery.WriteDisposition.WRITE_TRUNCATE,
                ignore_unknown_values=False,
                max_bad_records=0,
            ),
        )
        job.result()
        return int(job.output_rows or 0)

    def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        job = self._client.query(
            sql,
            location=self._location,
            job_config=bigquery.QueryJobConfig(maximum_bytes_billed=self._cap, query_parameters=params or []),
        )
        return [dict(r.items()) for r in job.result()]

    def num_rows(self, table_id: str) -> int | None:
        try:
            return int(self._client.get_table(table_id).num_rows or 0)
        except Exception as exc:
            if exc.__class__.__name__ == "NotFound":
                return None
            raise

    def delete_table(self, table_id: str) -> None:
        self._client.delete_table(table_id, not_found_ok=True)
