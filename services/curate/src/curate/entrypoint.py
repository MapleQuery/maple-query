"""curate CLI: build the curated tables.

curate people                 # people, person_names, person_terms
curate contributions          # person_contributions (after people)
curate politicians            # PM + premier profiles (politicians, records, coverage, ...)
curate people --dry-run --out /tmp/curate   # JSONL, no BigQuery
"""

from __future__ import annotations

import json
from pathlib import Path

import typer

from curate.clients.bq import RealBqClient
from curate.clients.gcs import RealGcsClient
from curate.clients.http import GcsArchiver, RealHttpClient
from curate.clients.openparliament import RealOpenParliamentClient
from curate.clients.ourcommons import RealOurCommonsClient
from curate.config.settings import Settings
from curate.core.runner import Deps, Plan, run_contributions, run_expenses, run_people, run_politicians
from curate.providers.logging import configure_logging, get_logger

app = typer.Typer(name="curate", help="MapleQuery Normalize (M3): build curated.* tables.")


def _deps(settings: Settings, *, dry_run: bool, need_op: bool, need_gcs: bool) -> Deps:
    log = get_logger("curate")
    if not dry_run and not settings.gcp_project_id:
        raise typer.BadParameter("CURATE_GCP_PROJECT_ID (or GCP_PROJECT_ID) is required unless --dry-run")
    return Deps(
        settings=settings,
        log=log,
        op=RealOpenParliamentClient(
            base_url=settings.openparliament_base,
            user_agent=settings.openparliament_user_agent,
            timeout_s=settings.request_timeout_seconds,
            detail_rps=settings.detail_requests_per_second,
        )
        if need_op
        else None,
        bq=None if dry_run else RealBqClient(project_id=settings.gcp_project_id),
        gcs=RealGcsClient(project_id=settings.gcp_project_id, bucket=settings.gcs_bucket)
        if need_gcs
        else None,
    )


@app.command()
def people(
    dry_run: bool = typer.Option(False, "--dry-run", help="Write JSONL to --out instead of BigQuery."),
    out: Path | None = typer.Option(None, "--out", help="Directory for --dry-run output."),
    allow_shrink: bool = typer.Option(False, "--allow-shrink", help="Override the >50% shrink guardrail."),
    max_detail: int | None = typer.Option(None, "--max-detail", help="Cap per-person detail fetches."),
) -> None:
    """Build people, person_names and person_terms from openparliament.ca."""
    configure_logging()
    settings = Settings()
    deps = _deps(settings, dry_run=dry_run, need_op=True, need_gcs=False)
    summary = run_people(
        deps, Plan(dry_run=dry_run, out_dir=out, allow_shrink=allow_shrink), max_detail=max_detail
    )
    typer.echo(json.dumps({"run_id": settings.run_id, **summary}))


@app.command()
def contributions(
    dry_run: bool = typer.Option(False, "--dry-run", help="Write JSONL to --out instead of BigQuery."),
    out: Path | None = typer.Option(None, "--out", help="Directory for --dry-run output."),
    source_file: Path | None = typer.Option(None, "--source-file", help="Local archive instead of GCS."),
    people_dir: Path | None = typer.Option(
        None, "--people-from", help="Read people from a `curate people --dry-run` directory."
    ),
    allow_shrink: bool = typer.Option(False, "--allow-shrink", help="Override the >50% shrink guardrail."),
) -> None:
    """Link Elections Canada contributions to people (person_contributions)."""
    configure_logging()
    settings = Settings()
    deps = _deps(settings, dry_run=dry_run, need_op=False, need_gcs=source_file is None)
    summary = run_contributions(
        deps,
        Plan(dry_run=dry_run, out_dir=out, allow_shrink=allow_shrink),
        source_file=source_file,
        people_dir=people_dir,
    )
    typer.echo(json.dumps({"run_id": settings.run_id, **summary}))


@app.command()
def expenses(
    dry_run: bool = typer.Option(False, "--dry-run", help="Write JSONL to --out instead of BigQuery."),
    out: Path | None = typer.Option(None, "--out", help="Directory for --dry-run output."),
    people_dir: Path | None = typer.Option(
        None, "--people-from", help="Read people from a `curate people --dry-run` directory."
    ),
    max_quarters: int | None = typer.Option(None, "--max-quarters", help="Only the newest N quarters."),
    allow_shrink: bool = typer.Option(False, "--allow-shrink", help="Override the >50% shrink guardrail."),
) -> None:
    """Link members' quarterly expenditures (ourcommons.ca) to people (person_expenses)."""
    configure_logging()
    settings = Settings()
    deps = _deps(settings, dry_run=dry_run, need_op=False, need_gcs=False)
    deps.ourcommons = RealOurCommonsClient(
        base_url=settings.ourcommons_base,
        user_agent=settings.ourcommons_user_agent,
        timeout_s=settings.request_timeout_seconds,
        rps=settings.ourcommons_requests_per_second,
    )
    summary = run_expenses(
        deps,
        Plan(dry_run=dry_run, out_dir=out, allow_shrink=allow_shrink),
        people_dir=people_dir,
        max_quarters=max_quarters,
    )
    typer.echo(json.dumps({"run_id": settings.run_id, **summary}))


@app.command()
def politicians(
    dry_run: bool = typer.Option(False, "--dry-run", help="Write JSONL to --out instead of BigQuery."),
    out: Path | None = typer.Option(None, "--out", help="Directory for --dry-run output."),
    only: list[str] = typer.Option([], "--only", help="Run only these source keys; carry the rest forward."),
    previous: Path | None = typer.Option(
        None, "--previous", help="Dry runs: a previous --out directory to carry failed sources from."
    ),
    no_archive: bool = typer.Option(False, "--no-archive", help="Do not archive fetched files to GCS."),
    skip_roster_check: bool = typer.Option(False, "--skip-roster-check", help="Development only."),
    allow_shrink: bool = typer.Option(False, "--allow-shrink", help="Override the >50% shrink guardrail."),
) -> None:
    """Build the PM + premier profiles: politicians, politician_names,
    office_terms, politician_records, source_coverage."""
    configure_logging()
    settings = Settings()
    deps = _deps(settings, dry_run=dry_run, need_op=False, need_gcs=False)
    archiver = (
        None
        if (dry_run or no_archive)
        else GcsArchiver(project_id=settings.gcp_project_id, bucket=settings.gcs_bucket)
    )
    deps.http = RealHttpClient(timeout_s=settings.politicians_timeout_seconds, archiver=archiver)
    summary = run_politicians(
        deps,
        Plan(dry_run=dry_run, out_dir=out, allow_shrink=allow_shrink),
        only=set(only) or None,
        previous_dir=previous if previous is not None else (out if dry_run else None),
        roster_check=not skip_roster_check,
    )
    typer.echo(json.dumps({"run_id": settings.run_id, **summary}, default=str))
