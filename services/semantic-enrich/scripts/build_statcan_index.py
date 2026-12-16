"""Rebuild semantic.statcan_cubes: one embedding per StatCan table title.

search_statcan_tables ranks tables by keywords AND by embedding distance
(reciprocal-rank fusion), so "how much do people pay for rent" finds the
CPI shelter table without a hand-written synonym. Run when StatCan adds
tables (new tables are still found by keywords until then):

    uv run python scripts/build_statcan_index.py            # writes the table
    uv run python scripts/build_statcan_index.py --dry-run  # counts only

Idempotent: the table is replaced whole (WRITE_TRUNCATE) each run.
Cost: ~8,000 short titles, about $0.003 of text-embedding-3-small.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.request
from datetime import UTC, datetime

from google.cloud import bigquery
from openai import OpenAI

from semantic_enrich.core.statcan_tools import TABLE_ALIASES

MODEL = "text-embedding-3-small"
TABLE = "maplequery.semantic.statcan_cubes"
WDS = "https://www150.statcan.gc.ca/t1/wds/rest/getAllCubesListLite"


def index_text(cube: dict) -> str:
    title = str(cube.get("cubeTitleEn") or "").strip()
    alias = TABLE_ALIASES.get(int(cube.get("productId") or 0), "")
    return f"{title}. {alias}".strip(" .") if alias else title


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--table", default=TABLE)
    args = ap.parse_args()

    req = urllib.request.Request(WDS, headers={"User-Agent": "MapleQuery-statcan-index/0.1"})
    with urllib.request.urlopen(req, timeout=180) as resp:
        cubes = json.loads(resp.read())
    rows = [(int(c["productId"]), index_text(c)) for c in cubes if c.get("cubeTitleEn")]
    print(f"{len(rows)} tables")
    if args.dry_run:
        return 0

    key = subprocess.run(
        [
            "gcloud",
            "secrets",
            "versions",
            "access",
            "latest",
            "--secret=openai-api-key",
            "--project=maplequery",
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    client = OpenAI(api_key=key)
    vectors: list[list[float]] = []
    tokens = 0
    for i in range(0, len(rows), 1000):
        batch = [t for _, t in rows[i : i + 1000]]
        resp = client.embeddings.create(model=MODEL, input=batch)
        vectors += [list(d.embedding) for d in resp.data]
        tokens += resp.usage.total_tokens
    print(f"embedded {len(vectors)} titles, {tokens} tokens (~${tokens * 0.02 / 1e6:.4f})")

    built = datetime.now(UTC).isoformat()
    payload = [
        {"product_id": pid, "title": text, "embedding_model": MODEL, "embedding": vec, "built_at": built}
        for (pid, text), vec in zip(rows, vectors, strict=True)
    ]
    bq = bigquery.Client(project="maplequery")
    schema = [
        bigquery.SchemaField("product_id", "INT64", mode="REQUIRED"),
        bigquery.SchemaField("title", "STRING", mode="REQUIRED"),
        bigquery.SchemaField("embedding_model", "STRING", mode="REQUIRED"),
        bigquery.SchemaField("embedding", "FLOAT64", mode="REPEATED"),
        bigquery.SchemaField("built_at", "TIMESTAMP", mode="REQUIRED"),
    ]
    job = bq.load_table_from_json(
        payload,
        args.table,
        job_config=bigquery.LoadJobConfig(schema=schema, write_disposition="WRITE_TRUNCATE"),
    )
    job.result()
    print(f"wrote {job.output_rows} rows to {args.table}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
