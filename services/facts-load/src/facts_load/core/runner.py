"""One run: for each table, download the publisher's bulk file, type it,
stage it, reconcile it, and swap it in.

The swap happens only when the loaded row count equals the publisher's
DataStore total (read before the download and again after the load; a
match with either is accepted, since the publisher may publish mid-run).
Anything else is recorded in `facts.load_manifest` with a named reason
and the previous snapshot stays live.

Idempotent: a re-run against an unchanged file (same sha256 as the live
snapshot) writes only a manifest row with status `unchanged`; a re-run
against a changed file replaces the whole table in one transaction.
"""

from __future__ import annotations

import csv
import gzip
import hashlib
import io
import json
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from google.cloud import bigquery

from facts_load.clients.ckan import ResourceMeta
from facts_load.core.tables import TableSpec
from facts_load.core.transform import HeaderMismatchError, TransformStats, check_header, transform

csv.field_size_limit(64 * 1024 * 1024)

LIVE = "live"
UNCHANGED = "unchanged"
QUARANTINED = "quarantined"
FAILED = "failed"


class Ckan(Protocol):
    def resource(self, resource_id: str) -> ResourceMeta: ...
    def datastore_total(self, resource_id: str) -> int: ...
    def stream(self, url: str) -> Iterator[bytes]: ...


class Gcs(Protocol):
    def uri(self, name: str) -> str: ...
    def write_chunks(self, name: str, chunks: Any, *, content_type: str) -> None: ...
    def write_bytes(self, name: str, data: bytes, *, content_type: str) -> None: ...
    def open_read(self, name: str) -> Any: ...


class Bq(Protocol):
    project_id: str

    def load_json(self, *, uris: list[str], table_id: str, schema: list[bigquery.SchemaField]) -> int: ...
    def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]: ...
    def num_rows(self, table_id: str) -> int | None: ...
    def delete_table(self, table_id: str) -> None: ...


@dataclass
class Outcome:
    table: str
    status: str
    reason: str | None = None
    loaded_rows: int | None = None
    publisher_rows: tuple[int | None, int | None] = (None, None)
    manifest: dict[str, Any] = field(default_factory=dict)


def load_schema(schemas_dir: Path, spec: TableSpec) -> list[dict[str, Any]]:
    raw = json.loads((schemas_dir / spec.schema_file).read_text())
    if not isinstance(raw, list):
        raise ValueError(f"{spec.schema_file} must be a JSON array")
    return raw


class Runner:
    def __init__(
        self,
        *,
        ckan: Ckan,
        gcs: Gcs,
        bq: Bq,
        schemas_dir: Path,
        dataset: str,
        staging_dataset: str,
        rows_per_shard: int,
        log: Any,
        run_id: str | None = None,
        force: bool = False,
    ) -> None:
        self.ckan, self.gcs, self.bq = ckan, gcs, bq
        self.schemas_dir = schemas_dir
        self.dataset, self.staging_dataset = dataset, staging_dataset
        self.rows_per_shard = rows_per_shard
        self.log = log
        self.run_id = run_id or uuid.uuid4().hex
        # Reload even when the file is unchanged: for a transform change
        # that alters what is stored. Still reconciled and swapped whole.
        self.force = force

    # ── helpers ──

    def _tid(self, dataset: str, table: str) -> str:
        return f"{self.bq.project_id}.{dataset}.{table}"

    def _manifest_table(self) -> str:
        return self._tid(self.dataset, "load_manifest")

    def last_live(self, table: str) -> dict[str, Any] | None:
        rows = self.bq.query(
            f"SELECT run_id, file_sha256, loaded_rows FROM `{self._manifest_table()}` "
            "WHERE table_name = @t AND status = 'live' ORDER BY finished_at DESC LIMIT 1",
            [bigquery.ScalarQueryParameter("t", "STRING", table)],
        )
        return rows[0] if rows else None

    def _record(self, row: dict[str, Any]) -> None:
        cols = list(row)
        self.bq.query(
            f"INSERT INTO `{self._manifest_table()}` ({', '.join(cols)}) "
            f"VALUES ({', '.join('@' + c for c in cols)})",
            [_param(c, v) for c, v in row.items()],
        )

    # ── one table ──

    def run_table(self, spec: TableSpec) -> Outcome:
        started = datetime.now(UTC)
        base: dict[str, Any] = {
            "run_id": self.run_id,
            "table_name": spec.name,
            "resource_id": spec.resource_id,
            "package_id": spec.package_id,
            "dataset_url": spec.dataset_url,
            "started_at": started,
        }
        log = self.log.bind(table=spec.name, run_id=self.run_id)
        try:
            return self._run_table(spec, base, log)
        except Exception as exc:
            reason = f"{type(exc).__name__}: {str(exc)[:500]}"
            log.error("facts_load.failed", reason=reason)
            row = {**base, "status": FAILED, "reason": reason, "finished_at": datetime.now(UTC)}
            self._record(row)
            return Outcome(spec.name, FAILED, reason, manifest=row)

    def _run_table(self, spec: TableSpec, base: dict[str, Any], log: Any) -> Outcome:
        schema = load_schema(self.schemas_dir, spec)
        meta = self.ckan.resource(spec.resource_id)
        before = self.ckan.datastore_total(spec.resource_id)
        base.update(
            source_url=meta.url,
            source_last_modified=meta.last_modified,
            package_id=meta.package_id or spec.package_id,
            publisher_rows_before=before,
        )
        day = base["started_at"].strftime("%Y-%m-%d")
        source_name = f"source/{spec.name}/{day}/{self.run_id}.csv"
        digest = hashlib.sha256()
        size = 0

        def tee() -> Iterator[bytes]:
            nonlocal size
            for chunk in self.ckan.stream(meta.url):
                digest.update(chunk)
                size += len(chunk)
                yield chunk

        log.info("facts_load.download", url=meta.url, publisher_rows=before)
        self.gcs.write_chunks(source_name, tee(), content_type="text/csv")
        sha = digest.hexdigest()
        base.update(file_sha256=sha, file_bytes=size, gcs_uri=self.gcs.uri(source_name))

        live = self.last_live(spec.name)
        live_rows = self.bq.num_rows(self._tid(self.dataset, spec.name))
        if not self.force and live and live["file_sha256"] == sha and live_rows == live["loaded_rows"]:
            row = {
                **base,
                "status": UNCHANGED,
                "reason": f"same file as live run {live['run_id']}",
                "loaded_rows": live["loaded_rows"],
                "finished_at": datetime.now(UTC),
            }
            self._record(row)
            log.info("facts_load.unchanged")
            return Outcome(spec.name, UNCHANGED, loaded_rows=live["loaded_rows"], manifest=row)

        stats = TransformStats()
        try:
            shards = self._write_shards(spec, schema, source_name, stats)
        except HeaderMismatchError as exc:
            return self._quarantine(base, "header_mismatch", str(exc), log)

        stage = self._tid(self.staging_dataset, f"{spec.name}_{self.run_id}")
        bq_schema = [bigquery.SchemaField.from_api_repr(f) for f in schema]
        loaded = self.bq.load_json(uris=shards, table_id=stage, schema=bq_schema)
        base.update(loaded_rows=loaded, parse_error_rows=stats.parse_error_rows)
        if loaded != stats.rows:
            return self._quarantine(base, "load_count_mismatch", f"parsed {stats.rows}, loaded {loaded}", log)

        after = self.ckan.datastore_total(spec.resource_id)
        base["publisher_rows_after"] = after
        if loaded not in (before, after):
            return self._quarantine(
                base,
                "row_count_mismatch",
                f"loaded {loaded:,} rows; publisher DataStore says {before:,} (before) / {after:,} (after)",
                log,
            )

        period = self.bq.query(
            f"SELECT MIN(fiscal_year) AS lo, MAX(fiscal_year) AS hi FROM `{stage}` "
            "WHERE fiscal_year IS NOT NULL AND fiscal_year <= FORMAT_DATE('%Y', CURRENT_DATE()) || '-99'"
        )[0]
        manifest = {
            **base,
            "status": LIVE,
            "reason": None,
            "period_min": period["lo"],
            "period_max": period["hi"],
        }
        self._swap(spec, schema, stage, manifest)
        live_now = self.bq.num_rows(self._tid(self.dataset, spec.name))
        if live_now != loaded:
            raise RuntimeError(f"after swap facts.{spec.name} has {live_now} rows, expected {loaded}")
        self.bq.delete_table(stage)
        log.info("facts_load.live", rows=loaded, parse_error_rows=stats.parse_error_rows)
        return Outcome(spec.name, LIVE, loaded_rows=loaded, publisher_rows=(before, after), manifest=manifest)

    def _quarantine(self, base: dict[str, Any], reason: str, detail: str, log: Any) -> Outcome:
        row = {
            **base,
            "status": QUARANTINED,
            "reason": f"{reason}: {detail}",
            "finished_at": datetime.now(UTC),
        }
        self._record(row)
        log.warning("facts_load.quarantined", reason=reason, detail=detail)
        return Outcome(
            str(base["table_name"]),
            QUARANTINED,
            reason,
            loaded_rows=base.get("loaded_rows"),
            publisher_rows=(base.get("publisher_rows_before"), base.get("publisher_rows_after")),
            manifest=row,
        )

    def _write_shards(
        self, spec: TableSpec, schema: list[dict[str, Any]], source_name: str, stats: TransformStats
    ) -> list[str]:
        uris: list[str] = []
        with self.gcs.open_read(source_name) as raw:
            text = io.TextIOWrapper(raw, encoding="utf-8-sig", errors="strict", newline="")
            reader = csv.reader(text)
            header = next(reader, None)
            if header is None:
                raise HeaderMismatchError("file is empty")
            check_header(header, schema)
            buf = io.BytesIO()
            gz = gzip.GzipFile(fileobj=buf, mode="wb", compresslevel=5)
            in_shard = 0
            for row in transform(reader, spec=spec, schema=schema, run_id=self.run_id, stats=stats):
                gz.write(json.dumps(row, ensure_ascii=False).encode() + b"\n")
                in_shard += 1
                if in_shard >= self.rows_per_shard:
                    gz.close()
                    uris.append(self._put_shard(spec, len(uris), buf.getvalue()))
                    buf = io.BytesIO()
                    gz = gzip.GzipFile(fileobj=buf, mode="wb", compresslevel=5)
                    in_shard = 0
            gz.close()
            if in_shard or not uris:
                uris.append(self._put_shard(spec, len(uris), buf.getvalue()))
        return uris

    def _put_shard(self, spec: TableSpec, index: int, data: bytes) -> str:
        name = f"stage/{spec.name}/{self.run_id}/part-{index:05d}.json.gz"
        self.gcs.write_bytes(name, data, content_type="application/gzip")
        return self.gcs.uri(name)

    def _swap(
        self, spec: TableSpec, schema: list[dict[str, Any]], stage: str, manifest: dict[str, Any]
    ) -> None:
        target = self._tid(self.dataset, spec.name)
        cols = [f["name"] for f in schema]
        select = []
        for c in cols:
            if c == "is_latest_amendment" and spec.latest_partition:
                select.append(
                    f"(ROW_NUMBER() OVER (PARTITION BY {spec.latest_partition} "
                    f"ORDER BY {spec.latest_order}) = 1) AS is_latest_amendment"
                )
            else:
                select.append(c)
        manifest = {**manifest, "finished_at": datetime.now(UTC)}
        mcols = list(manifest)
        script = (
            "BEGIN TRANSACTION;\n"
            f"DELETE FROM `{target}` WHERE TRUE;\n"
            f"INSERT INTO `{target}` ({', '.join(cols)})\n"
            f"SELECT {', '.join(select)} FROM `{stage}`;\n"
            f"INSERT INTO `{self._manifest_table()}` ({', '.join(mcols)}) "
            f"VALUES ({', '.join('@' + c for c in mcols)});\n"
            "COMMIT TRANSACTION;"
        )
        self.bq.query(script, [_param(c, v) for c, v in manifest.items()])


def _param(name: str, value: Any) -> bigquery.ScalarQueryParameter:
    if isinstance(value, datetime):
        return bigquery.ScalarQueryParameter(name, "TIMESTAMP", value)
    if isinstance(value, bool):
        return bigquery.ScalarQueryParameter(name, "BOOL", value)
    if isinstance(value, int):
        return bigquery.ScalarQueryParameter(name, "INT64", value)
    if value is None:
        kind = "INT64" if name.endswith(("_rows", "_bytes", "_before", "_after")) else "STRING"
        if name.endswith(("_at", "_modified")):
            kind = "TIMESTAMP"
        return bigquery.ScalarQueryParameter(name, kind, None)
    return bigquery.ScalarQueryParameter(name, "STRING", str(value))
