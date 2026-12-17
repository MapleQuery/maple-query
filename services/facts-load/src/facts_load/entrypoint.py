"""CLI: `facts-load run [--table NAME ...]`. The Cloud Run Job runs it
with no arguments (all four tables)."""

from __future__ import annotations

import sys

import typer

from facts_load.clients.bq import BqClient
from facts_load.clients.ckan import CkanClient
from facts_load.clients.gcs import GcsClient
from facts_load.config.settings import Settings
from facts_load.core.runner import FAILED, Runner
from facts_load.core.tables import TABLES
from facts_load.providers.logging import configure_logging, get_logger

app = typer.Typer(add_completion=False, no_args_is_help=True)


@app.callback()
def main() -> None:
    """MapleQuery facts-load."""


@app.command()
def run(
    table: list[str] = typer.Option(
        None, "--table", "-t", help="Table(s) to load (default: all): grants, contracts, travel, hospitality."
    ),
    force: bool = typer.Option(
        False, "--force", help="Reload even if the file is unchanged (after a transform change)."
    ),
) -> None:
    """Reload facts.* from the publishers' bulk files."""
    configure_logging()
    log = get_logger("facts_load")
    settings = Settings()
    names = table or list(TABLES)
    unknown = [n for n in names if n not in TABLES]
    if unknown:
        raise typer.BadParameter(f"unknown table(s): {unknown}; known: {list(TABLES)}")
    runner = Runner(
        ckan=CkanClient(
            base=settings.ckan_base,
            user_agent=settings.user_agent,
            timeout=settings.request_timeout_seconds,
        ),
        gcs=GcsClient(project_id=settings.gcp_project_id, bucket=settings.bucket),
        bq=BqClient(
            project_id=settings.gcp_project_id,
            location=settings.bq_location,
            maximum_bytes_billed=settings.maximum_bytes_billed,
        ),
        schemas_dir=settings.schemas_dir,
        dataset=settings.dataset,
        staging_dataset=settings.staging_dataset,
        rows_per_shard=settings.rows_per_shard,
        log=log,
        force=force,
    )
    outcomes = [runner.run_table(TABLES[n]) for n in names]
    for o in outcomes:
        log.info(
            "facts_load.outcome",
            table=o.table,
            status=o.status,
            reason=o.reason,
            loaded_rows=o.loaded_rows,
            publisher_rows=o.publisher_rows,
        )
    # Quarantine is a handled outcome (previous snapshot stays live);
    # a failure is not, and fails the job so Cloud Run reports it.
    if any(o.status == FAILED for o in outcomes):
        sys.exit(1)
