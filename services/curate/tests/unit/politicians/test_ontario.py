"""Ontario adapters on trimmed copies of the real files (TMH JSON, Public
Accounts CSV, OLA member page, Elections Ontario API, OICO form)."""

from __future__ import annotations

import dataclasses
import hashlib
import json
from collections.abc import Callable
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import registry
from curate.core.politicians.adapters import ontario as on
from curate.core.politicians.model import AdapterContext, SourceShapeError

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "politicians" / "on"
Route = bytes | Callable[..., bytes]


def _f(name: str) -> bytes:
    return (FIX / name).read_bytes()


class FakeHttp:
    """GET/POST by URL (query string included for GETs with params)."""

    def __init__(self, routes: dict[str, Route]) -> None:
        self.routes = routes
        self.calls: list[tuple[str, Any]] = []

    def _answer(self, url: str, payload: Any = None) -> Fetched:
        self.calls.append((url, payload))
        if url not in self.routes:
            raise FetchError(url, 404, "not found")
        route = self.routes[url]
        body = route(payload) if callable(route) else route
        return Fetched(url, 200, body, hashlib.sha256(body).hexdigest(), "")

    def get(self, url: str, *, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        if params:
            url = url + "?" + "&".join(f"{k}={v}" for k, v in sorted(params.items()))
        return self._answer(url)

    def post(
        self, url: str, *, data: Any = None, json: Any = None, headers: Any = None, archive_as: Any = None
    ) -> Fetched:
        return self._answer(url, data if data is not None else json)

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


def ctx_for(key: str, http: FakeHttp, **params: Any) -> AdapterContext:
    d = registry.default_sources_dir()
    spec = next(s for s in registry.load_sources(d) if s.key == key)
    spec = dataclasses.replace(spec, params={**spec.params, "pause_s": 0, **params})
    person = next(p for p in registry.load_roster(d) if p.slug == spec.person)
    return AdapterContext(http=http, person=person, spec=spec, today=date(2025, 1, 15))


def test_registry_entries_cover_every_category() -> None:
    d = registry.default_sources_dir()
    specs = [s for s in registry.load_sources(d) if s.jurisdiction == "on"]
    people = [p for p in registry.load_roster(d) if p.slug == "doug-ford"]
    assert registry.validate(people, specs) == []


# ── TMH ──

TMH_2024 = "https://files.ontario.ca/pd_annual_en/2024/fiscal.json"


def test_tmh_keeps_premier_office_rows_and_quarantines_bad_ones() -> None:
    http = FakeHttp({TMH_2024: _f("fiscal_2024.json")})
    ctx = ctx_for("on.tmh_premier", http, first_year=2024)
    drafts = on.tmh_expenses(ctx)
    # 2 good Ford rows; the same name in another ministry and other people are excluded.
    assert [(d.event_date, d.amount, d.location) for d in drafts] == [
        (date(2024, 4, 5), Decimal("1410.14"), "Ottawa, ON"),
        (date(2024, 4, 29), Decimal("1321.58"), "Ottawa, ON"),
    ]
    assert all(d.office == "premier" and d.fiscal_year == "2024-25" for d in drafts)
    assert sum(ctx.quarantined.values()) == 2  # unparseable date + short row
    again = on.tmh_expenses(
        ctx_for("on.tmh_premier", FakeHttp({TMH_2024: _f("fiscal_2024.json")}), first_year=2024)
    )
    assert [d.locator for d in drafts] == [d.locator for d in again]


def test_tmh_missing_newest_year_is_skipped_but_old_year_fails() -> None:
    ctx = ctx_for("on.tmh_premier", FakeHttp({TMH_2024: _f("fiscal_2024.json")}), first_year=2022)
    with pytest.raises(FetchError):  # 2022 is old: a missing file is an error (2023 may be unpublished)
        on.tmh_expenses(ctx)


# ── Public Accounts ──

PA_PKG = f"{on.CKAN_ON}?id={on.PA_PACKAGE}"


def _pa_http() -> FakeHttp:
    pkg = json.loads(_f("pa_package.json"))
    url = next(r["url"] for r in pkg["result"]["resources"] if r["name"] == "2025-2026")
    return FakeHttp({PA_PKG: _f("pa_package.json"), url: _f("pa_2025-26.csv")})


def test_public_accounts_premier_salary_and_travel_total() -> None:
    drafts = on.public_accounts_premier(ctx_for("on.public_accounts_premier", _pa_http()))
    got = {d.record_type: (d.amount, d.is_cumulative, d.fiscal_year) for d in drafts}
    assert got == {
        "travel_annual_total": (Decimal("37992.00"), True, "2025-26"),
        "salary": (Decimal("127312.00"), False, "2025-26"),
    }


def test_public_accounts_contracts_are_department_spending() -> None:
    ctx = ctx_for("on.public_accounts_contracts", _pa_http())
    drafts = on.public_accounts_contracts(ctx)
    assert [(d.counterparty, d.amount) for d in drafts] == [("Accounts Under $50,000", Decimal("135740.00"))]
    assert drafts[0].details and drafts[0].details["note"].startswith("Department contract")
    assert ctx.quarantined["bad_amount"] == 1


# ── OLA member page ──

MEMBER = "https://www.ola.org/en/members/all/doug-ford"
BILL_1 = "https://www.ola.org/en/legislative-business/bills/parliament-44/session-1/bill-1"


def test_ola_votes_follow_load_more_and_dedupe() -> None:
    http = FakeHttp({MEMBER: _f("ola_member.html"), MEMBER + "?page=1": _f("ola_member_p1.html")})
    ctx = ctx_for("on.ola_votes", http)
    drafts = on.ola_votes(ctx)
    assert len(drafts) == 3  # 2 on page 0, 1 new on page 1 (+1 repeat, +1 bad date)
    assert drafts[0].event_date == date(2026, 12, 10)
    assert drafts[0].details == {"vote": "Aye", "motion": "Vote on third reading"}
    assert ctx.quarantined["bad_date"] == 1
    assert len({d.locator for d in drafts}) == 3


def test_ola_bills_confirm_sponsor_on_bill_page() -> None:
    http = FakeHttp({MEMBER: _f("ola_member.html"), BILL_1: _f("ola_bill_1.html")})
    drafts = on.ola_bills(ctx_for("on.ola_bills", http))
    assert [(d.locator, d.event_date) for d in drafts] == [("44-1:1", date(2025, 4, 15))]
    ctx = ctx_for("on.ola_bills", http)
    ctx = dataclasses.replace(ctx, spec=dataclasses.replace(ctx.spec, names=("Downey, Hon. Doug",)))
    assert on.ola_bills(ctx) == []
    assert ctx.quarantined["sponsor_not_named_on_bill_page"] == 1


# ── Elections Ontario ──


def test_contributions_aggregate_per_return_without_names() -> None:
    http = FakeHttp({on.EO_API: _f("eo_search.json")})
    ctx = ctx_for("on.elections_contributions", http)
    drafts = on.elections_ontario_contributions(ctx)
    assert len(http.calls) == 1  # one query for all spellings
    by = {d.locator: d for d in drafts}
    assert set(by) == {"return:8665:Final", "return:9734:Final"}  # FORD, DOUGLAS excluded
    assert by["return:8665:Final"].amount == Decimal("300.00")
    assert by["return:8665:Final"].details["contribution_count"] == 2  # type: ignore[index]
    assert ctx.quarantined["bad_amount"] == 1
    blob = json.dumps([d.details_json() for d in drafts])
    for r in json.loads(_f("eo_search.json"))["results"]:
        assert r["contributorName"] not in blob


# ── Integrity Commissioner ──


def _oico(payload: Any) -> bytes:
    if payload is None:
        return _f("oico_index.html")
    if payload["__EVENTTARGET"].endswith("ddlYear"):
        return _f("oico_year.html")
    return _f("oico_statement.html")


def test_oico_statement_and_gifts() -> None:
    http = FakeHttp({on.OICO: _oico})
    ctx = ctx_for("on.oico_disclosures", http, first_year=2025)
    drafts = on.oico_disclosures(ctx)
    kinds = [d.record_type for d in drafts]
    assert kinds == ["disclosure_statement", "gift"]
    st = drafts[0]
    assert st.event_date == date(2025, 2, 27)
    assert st.details and st.details["assets"].startswith("Management trust dated August 28, 2018.")
    assert "Karla" not in (st.details_json() or "")  # spouse section never read
    assert drafts[1].title.startswith("A model aircraft from Airbus Helicopters Canada")
    # the member selector also lists "Doug Downey": never picked
    posted = [p for _u, p in http.calls if p and p["__EVENTTARGET"].endswith("ddlMemberName")]
    assert [p["ctl00$BodyContent$ddlMemberName"] for p in posted] == ["75331d06-c331-f011-8c4d-002248b154b5"]


def test_oico_riding_not_listed_is_quarantined() -> None:
    ctx = ctx_for(
        "on.oico_disclosures", FakeHttp({on.OICO: _oico}), first_year=2025, ridings=["Ottawa South"]
    )
    assert on.oico_disclosures(ctx) == []
    assert ctx.quarantined["riding_not_listed_for_name"] == 1


def test_oico_wrong_statement_raises() -> None:
    def other(payload: Any) -> bytes:
        body = _oico(payload)
        return (
            body.replace(b">Doug Ford<", b">Doug Downey<")
            if payload and "ddlMemberName" in str(payload["__EVENTTARGET"])
            else body
        )

    with pytest.raises(SourceShapeError):
        on.oico_disclosures(ctx_for("on.oico_disclosures", FakeHttp({on.OICO: other}), first_year=2025))


def test_tmh_same_name_with_a_staff_role_is_not_his_claim() -> None:
    data = json.loads(_f("fiscal_2024.json"))
    staff = list(data["aaData"][0])
    staff[1] = "Staff to Minister"
    staff[4] = "Provided support to the Premier while travelling on ministry-related business."
    staff[5] = staff[6] = "2024-07-06"
    data["aaData"].append(staff)
    ctx = ctx_for("on.tmh_premier", FakeHttp({TMH_2024: json.dumps(data).encode()}), first_year=2024)
    drafts = on.tmh_expenses(ctx)
    assert date(2024, 7, 6) not in {d.event_date for d in drafts}
    assert ctx.quarantined["name_match_but_staff_role"] == 1
