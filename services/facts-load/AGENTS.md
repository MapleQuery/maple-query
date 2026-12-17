# services/facts-load: read before working here

Nightly full reload of the four federal proactive-disclosure tables
(grants and contributions, contracts over $10K, travel, hospitality) from
open.canada.ca's bulk CSVs into typed `facts.*` BigQuery tables.
Operator doc: `docs/services/facts-load.md`.

Rules specific to this service:

1. **Reconcile or don't publish.** A snapshot goes live only when its row
   count equals the publisher's DataStore total. Any mismatch is a
   `quarantined` row in `facts.load_manifest` with a named reason; the
   previous snapshot stays live.
2. **Never drop a row.** A value that doesn't type is NULL in its column
   and kept verbatim in `_parse_errors`; a row with the wrong field count
   is kept whole. Dropping rows would break rule 1.
3. **Whole-table swaps only.** DELETE + INSERT + manifest row in one
   BigQuery transaction. Never MERGE partial files into a live table.
4. **Name keys are shared code.** `core/normalize.py` `org_key` /
   `person_key` have a copy in semantic-enrich
   (`core/facts_names.py`); both are pinned to
   `tests/fixtures/name_keys.json`. Change both, regenerate the fixture.
5. Schemas are `infra/terraform/schemas/facts_*.json` (shared with
   Terraform); `tests/unit/test_transform.py` pins the specs to them.
6. Every query passes `maximum_bytes_billed` (20 GB, facts tables only).

Checks: `uv run ruff check src tests && uv run mypy src && uv run pytest && uv run lint-imports`.
