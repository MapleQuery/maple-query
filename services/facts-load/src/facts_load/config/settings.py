"""Deploy-time configuration from environment variables (prefix FACTS_)."""

from __future__ import annotations

from pathlib import Path

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _find_schemas_dir() -> Path:
    """Walk up from cwd (then from this file) to `infra/terraform/schemas/`."""
    here = Path(__file__).resolve()
    for parent in [Path.cwd().resolve(), *Path.cwd().resolve().parents, *here.parents]:
        candidate = parent / "infra" / "terraform" / "schemas"
        if candidate.is_dir():
            return candidate
    return Path("infra/terraform/schemas")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="FACTS_", extra="ignore", populate_by_name=True)

    gcp_project_id: str = Field(
        default="maplequery",
        validation_alias=AliasChoices("FACTS_GCP_PROJECT_ID", "GCP_PROJECT_ID"),
    )
    bq_location: str = "northamerica-northeast1"
    dataset: str = "facts"
    staging_dataset: str = "facts_staging"
    bucket: str = "maplequery-facts"

    ckan_base: str = "https://open.canada.ca/data/api/action"
    user_agent: str = "MapleQuery-facts-load/0.1 (+https://maple-query.vercel.app; nightly batch)"
    request_timeout_seconds: float = 120.0
    download_attempts: int = 3

    rows_per_shard: int = 250_000
    # Bytes cap on every query facts-load runs (DML over its own tables).
    maximum_bytes_billed: int = 20_000_000_000

    schemas_dir: Path = Field(default_factory=_find_schemas_dir)
