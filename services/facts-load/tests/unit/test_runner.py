import gzip
import hashlib
import io
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import structlog

from facts_load.clients.ckan import ResourceMeta
from facts_load.core.runner import FAILED, LIVE, QUARANTINED, UNCHANGED, Runner
from facts_load.core.tables import TABLES
from facts_load.core.transform import source_columns

SCHEMAS = Path(__file__).resolve().parents[4] / "infra" / "terraform" / "schemas"


def travel_csv(n: int) -> bytes:
    import json

    cols = source_columns(json.loads((SCHEMAS / "facts_travel.json").read_text()))
    lines = [",".join(cols)]
    for i in range(n):
        row = dict.fromkeys(cols, "")
        row.update(name=f'"Doe, Jane {i}"', start_date="2025-05-01", total="10.5", owner_org="pco-bcp")
        lines.append(",".join(row[c] for c in cols))
    return ("\ufeff" + "\n".join(lines) + "\n").encode()


class FakeCkan:
    def __init__(self, body: bytes, totals: list[int]) -> None:
        self.body, self.totals = body, list(totals)

    def resource(self, resource_id: str) -> ResourceMeta:
        return ResourceMeta(
            resource_id, "pkg", "https://example/travelq.csv", datetime(2026, 12, 16, tzinfo=UTC), None
        )

    def datastore_total(self, resource_id: str) -> int:
        return self.totals.pop(0) if len(self.totals) > 1 else self.totals[0]

    def stream(self, url: str) -> Iterator[bytes]:
        yield self.body[:10]
        yield self.body[10:]


class FakeGcs:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def uri(self, name: str) -> str:
        return f"gs://b/{name}"

    def write_chunks(self, name: str, chunks: Any, *, content_type: str) -> None:
        self.objects[name] = b"".join(chunks)

    def write_bytes(self, name: str, data: bytes, *, content_type: str) -> None:
        self.objects[name] = data

    def open_read(self, name: str) -> Any:
        return io.BytesIO(self.objects[name])


class FakeBq:
    project_id = "p"

    def __init__(self, live: dict[str, Any] | None = None, live_rows: int | None = None) -> None:
        self.live, self.live_rows = live, live_rows
        self.queries: list[str] = []
        self.manifest: list[dict[str, Any]] = []
        self.deleted: list[str] = []

    def load_json(self, *, uris: list[str], table_id: str, schema: Any) -> int:
        n = 0
        for u in uris:
            n += gzip.decompress(self.gcs.objects[u.removeprefix("gs://b/")]).count(b"\n")
        self.staged = n
        return n

    def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        self.queries.append(sql)
        values = {p.name: p.value for p in params or []}
        if "INSERT INTO `p.facts.load_manifest`" in sql:
            self.manifest.append(values)
        if "BEGIN TRANSACTION" in sql:
            self.live_rows = self.staged
        if sql.startswith("SELECT run_id, file_sha256"):
            return [self.live] if self.live else []
        if sql.startswith("SELECT MIN(fiscal_year)"):
            return [{"lo": "2025-26", "hi": "2025-26"}]
        return []

    def num_rows(self, table_id: str) -> int | None:
        return self.live_rows

    def delete_table(self, table_id: str) -> None:
        self.deleted.append(table_id)


def make(body: bytes, totals: list[int], bq: FakeBq) -> Runner:
    gcs = FakeGcs()
    bq.gcs = gcs  # type: ignore[attr-defined]
    return Runner(
        ckan=FakeCkan(body, totals),
        gcs=gcs,
        bq=bq,
        schemas_dir=SCHEMAS,
        dataset="facts",
        staging_dataset="facts_staging",
        rows_per_shard=2,
        log=structlog.get_logger(),
        run_id="run1",
    )


def test_matching_count_swaps_in_one_transaction() -> None:
    bq = FakeBq()
    out = make(travel_csv(5), [5], bq).run_table(TABLES["travel"])
    assert out.status == LIVE and out.loaded_rows == 5
    swap = next(q for q in bq.queries if "BEGIN TRANSACTION" in q)
    assert "DELETE FROM `p.facts.travel` WHERE TRUE" in swap
    assert "INSERT INTO `p.facts.load_manifest`" in swap
    assert bq.manifest[-1]["status"] == LIVE and bq.manifest[-1]["loaded_rows"] == 5
    assert bq.deleted == ["p.facts_staging.travel_run1"]


def test_count_mismatch_quarantines_and_keeps_live_snapshot() -> None:
    bq = FakeBq(live_rows=999)
    out = make(travel_csv(5), [6, 7], bq).run_table(TABLES["travel"])
    assert out.status == QUARANTINED and out.reason == "row_count_mismatch"
    assert not any("BEGIN TRANSACTION" in q for q in bq.queries)
    assert bq.live_rows == 999
    assert bq.manifest[-1]["status"] == QUARANTINED


def test_publisher_count_after_load_is_accepted() -> None:
    bq = FakeBq()
    out = make(travel_csv(5), [4, 5], bq).run_table(TABLES["travel"])
    assert out.status == LIVE


def test_same_file_twice_is_a_noop() -> None:
    body = travel_csv(3)
    sha = hashlib.sha256(body).hexdigest()
    bq = FakeBq(live={"run_id": "old", "file_sha256": sha, "loaded_rows": 3}, live_rows=3)
    out = make(body, [3], bq).run_table(TABLES["travel"])
    assert out.status == UNCHANGED
    assert not any("BEGIN TRANSACTION" in q for q in bq.queries)


def test_force_reloads_an_unchanged_file_and_still_reconciles() -> None:
    body = travel_csv(3)
    sha = hashlib.sha256(body).hexdigest()
    bq = FakeBq(live={"run_id": "old", "file_sha256": sha, "loaded_rows": 3}, live_rows=3)
    runner = make(body, [3], bq)
    runner.force = True
    out = runner.run_table(TABLES["travel"])
    assert out.status == LIVE and out.loaded_rows == 3


def test_header_drift_quarantines() -> None:
    bq = FakeBq()
    out = make(b"a,b,c\n1,2,3\n", [1], bq).run_table(TABLES["travel"])
    assert out.status == QUARANTINED and out.reason == "header_mismatch"


def test_unexpected_error_is_recorded_as_failed() -> None:
    bq = FakeBq()
    runner = make(travel_csv(1), [1], bq)

    def boom(url: str) -> Iterator[bytes]:
        raise ConnectionError("reset")

    runner.ckan.stream = boom  # type: ignore[method-assign]
    out = runner.run_table(TABLES["travel"])
    assert out.status == FAILED and "ConnectionError" in (out.reason or "")
    assert bq.manifest[-1]["status"] == FAILED
