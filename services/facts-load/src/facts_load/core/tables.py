"""The four federal proactive-disclosure tables facts-load mirrors.

Column types come from `infra/terraform/schemas/facts_<name>.json`
(shared with Terraform). This module says only what the schema can't:
where the file lives, which date drives `fiscal_year`, which name column
gets a key, and how amendments collapse.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from facts_load.core.normalize import org_key, person_key


@dataclass(frozen=True)
class TableSpec:
    name: str
    resource_id: str
    package_id: str
    title: str
    fiscal_date_column: str
    key_column: str
    key_source: str
    key_fn: Callable[[str | None], str | None]
    cluster: tuple[str, ...]
    # SQL expression (over the staged table) for is_latest_amendment, or
    # None when the table has no amendments.
    latest_partition: str | None = None
    latest_order: str | None = None

    @property
    def schema_file(self) -> str:
        return f"facts_{self.name}.json"

    @property
    def dataset_url(self) -> str:
        return f"https://open.canada.ca/data/en/dataset/{self.package_id}/resource/{self.resource_id}"


TABLES: dict[str, TableSpec] = {
    t.name: t
    for t in (
        TableSpec(
            name="grants",
            resource_id="1d15a62f-5656-49ad-8c88-f40ce689d831",
            package_id="432527ab-7aac-45b5-81d6-7597107a7013",
            title="Proactive Disclosure - Grants and Contributions",
            fiscal_date_column="agreement_start_date",
            key_column="recipient_key",
            key_source="recipient_legal_name",
            key_fn=org_key,
            cluster=("owner_org", "fiscal_year", "recipient_key"),
            # Each amendment republishes the agreement with its full,
            # current value.
            latest_partition="owner_org, COALESCE(ref_number, CONCAT('row:', CAST(_row_number AS STRING)))",
            latest_order="amendment_number DESC NULLS LAST, amendment_date DESC NULLS LAST, _row_number DESC",
        ),
        TableSpec(
            name="contracts",
            resource_id="fac950c0-00d5-4ec1-a4d3-9cbebf98a305",
            package_id="d8f85d91-7dec-4fd1-8055-483b77225d8b",
            title="Proactive Publication - Contracts over $10,000",
            fiscal_date_column="contract_date",
            key_column="vendor_key",
            key_source="vendor_name",
            key_fn=org_key,
            cluster=("owner_org", "fiscal_year", "vendor_key"),
            # An amended contract is reported again under the same
            # procurement_id with the cumulative contract_value.
            latest_partition=(
                "owner_org, COALESCE(procurement_id, CONCAT('row:', CAST(_row_number AS STRING))), "
                "COALESCE(vendor_key, '')"
            ),
            latest_order="reporting_period DESC NULLS LAST, contract_date DESC NULLS LAST, _row_number DESC",
        ),
        TableSpec(
            name="travel",
            resource_id="8282db2a-878f-475c-af10-ad56aa8fa72c",
            package_id="009f9a49-c2d9-4d29-a6d4-1a228da335ce",
            title="Proactive Disclosure - Travel Expenses",
            fiscal_date_column="start_date",
            key_column="name_key",
            key_source="name",
            key_fn=person_key,
            cluster=("owner_org", "fiscal_year", "name_key"),
        ),
        TableSpec(
            name="hospitality",
            resource_id="7b301f1a-2a7a-48bd-9ea9-e0ac4a5313ed",
            package_id="b9f51ef4-4605-4ef2-8231-62a2edda1b54",
            title="Proactive Disclosure - Hospitality Expenses",
            fiscal_date_column="start_date",
            key_column="name_key",
            key_source="name",
            key_fn=person_key,
            cluster=("owner_org", "fiscal_year", "name_key"),
        ),
    )
}
