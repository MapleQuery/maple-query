"""`GET /politicians` and `/politicians/{slug}`: the web profile pages
read the same curated tables as the agent's politician_profile tool."""

from __future__ import annotations

from datetime import date

import pytest
from fastapi.testclient import TestClient
from semantic_enrich.core import politician_tools

from tests.conftest import FIXED_TOKEN, FakeBqClient

AUTH = {"Authorization": f"Bearer {FIXED_TOKEN}"}
PERSON = {
    "person_id": "pol:ab:danielle-smith",
    "slug": "danielle-smith",
    "display_name": "Danielle Smith",
    "jurisdiction": "ab",
    "jurisdiction_name": "Alberta",
    "level": "provincial",
    "current_office": "premier",
    "current_title": "Premier of Alberta",
    "party": "UCP",
    "in_office_since": date(2022, 10, 11),
    "official_profile_url": "https://www.alberta.ca/premier",
    "notes": None,
    "names": ["Smith,Danielle"],
}
COV = {
    "person_id": "pol:ab:danielle-smith",
    "category": "executive_expenses",
    "source_key": "ab.goa_expenses",
    "status": "ingested",
    "reason": None,
    "publisher": "Government of Alberta",
    "source_url": "https://www.alberta.ca/travel-expense-disclosure",
    "records": 3,
    "quarantined": 0,
    "earliest_date": date(2025, 1, 1),
    "latest_date": date(2026, 7, 1),
    "next_expected": None,
    "updated_at": None,
}
RECORD = {
    "category": "executive_expenses",
    "record_type": "travel",
    "office": "premier",
    "event_date": date(2026, 7, 1),
    "period_start": None,
    "period_end": None,
    "fiscal_year": "2026-27",
    "amount_cad": "812.40",
    "is_cumulative": False,
    "title": "Travel to Calgary Stampede events",
    "counterparty": None,
    "location": "Calgary",
    "details": None,
    "source_publisher": "Government of Alberta",
    "source_url": "https://expenses.alberta.ca/files/goa_expenses.csv",
    "source_key": "ab.goa_expenses",
}


@pytest.fixture(autouse=True)
def _fresh() -> None:
    politician_tools.reset_cache()


def _tables(fake_bq: FakeBqClient) -> None:
    fake_bq.queries = [
        ("ARRAY(SELECT n.name_raw", [PERSON]),
        ("SELECT person_id, category, status, records, latest_date", [COV]),
        ("office_terms", []),
        ("WHERE person_id = @pid AND (@cat IS NULL", [COV]),
        ("GROUP BY category, record_type, office", []),
        ("LIMIT @lim", [RECORD]),
    ]


def test_list(client: TestClient, fake_bq: FakeBqClient) -> None:
    _tables(fake_bq)
    r = client.get("/politicians", headers=AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["politicians"][0]["slug"] == "danielle-smith"
    assert body["politicians"][0]["categories"]["executive_expenses"]["status"] == "ingested"


def test_detail_and_404(client: TestClient, fake_bq: FakeBqClient) -> None:
    _tables(fake_bq)
    r = client.get("/politicians/danielle-smith", headers=AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["records"]["executive_expenses"][0]["source_url"].startswith("https://expenses.alberta.ca/")
    assert client.get("/politicians/nobody", headers=AUTH).status_code == 404


def test_requires_auth(client: TestClient) -> None:
    assert client.get("/politicians").status_code in (401, 403)
