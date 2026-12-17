"""The politician-profile framework: deterministic ids, term assignment,
quarantine of non-government links, stale-on-failure, the shrink guard,
the roster check, and that the checked-in registry validates."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest

from curate.clients.http import Fetched, FetchError
from curate.core.politicians import build as b
from curate.core.politicians import registry
from curate.core.politicians.model import (
    CATEGORIES,
    AdapterContext,
    Draft,
    RosterPerson,
    RosterTerm,
    SourceShapeError,
    SourceSpec,
    money,
)

TODAY = date(2026, 12, 16)


class Log:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, Any]]] = []

    def info(self, event: str, **kw: Any) -> None:
        self.events.append((event, kw))

    warning = info


class FakeHttp:
    def __init__(self, pages: dict[str, str | Exception]) -> None:
        self.pages = pages

    def get(self, url: str, params: Any = None, headers: Any = None, archive_as: Any = None) -> Fetched:
        got = self.pages.get(url)
        if isinstance(got, Exception):
            raise got
        if got is None:
            raise FetchError(url, 404, "not found")
        return Fetched(url=url, status=200, body=got.encode(), sha256="x", content_type="text/html")

    def post(self, *a: Any, **k: Any) -> Fetched:  # pragma: no cover
        raise AssertionError("unused")

    def download(self, *a: Any, **k: Any) -> Any:  # pragma: no cover
        raise AssertionError("unused")


PERSON = RosterPerson(
    slug="jane-doe",
    display_name="Jane Doe",
    jurisdiction="on",
    jurisdiction_name="Ontario",
    level="provincial",
    office="premier",
    title="Premier of Ontario",
    party="P",
    in_office_since=date(2020, 1, 1),
    official_profile_url="https://www.ontario.ca/premier",
    check_url="https://www.ontario.ca/premier",
    check_text="Premier Jane Doe",
    people_person_id=None,
    notes=None,
    terms=(
        RosterTerm(
            "premier", "Premier of Ontario", date(2020, 1, 1), None, "P", None, "https://www.ontario.ca/p"
        ),
        RosterTerm("member", "MPP", date(2018, 6, 7), None, "P", "Etobicoke", "https://www.ola.org/m"),
    ),
    names=(),
)


def _spec(key: str = "on.x", **kw: Any) -> SourceSpec:
    base: dict[str, Any] = {
        "key": key,
        "jurisdiction": "on",
        "person": "jane-doe",
        "category": "executive_expenses",
        "publisher": "Government of Ontario",
        "url": "https://www.ontario.ca/data",
        "status": "active",
        "adapter": "x.y",
    }
    base.update(kw)
    return SourceSpec(**base)


def _draft(loc: str, **kw: Any) -> Draft:
    base: dict[str, Any] = {
        "record_type": "travel",
        "title": f"Trip {loc}",
        "source_url": "https://www.ontario.ca/file.csv",
        "locator": loc,
        "extraction": "csv",
        "event_date": date(2024, 5, 1),
        "amount": Decimal("10.50"),
    }
    base.update(kw)
    return Draft(**base)


def _build(
    drafts_or_exc: Any, *, previous: Any = None, spec: SourceSpec | None = None, **kw: Any
) -> b.ProfileTables:
    def adapter(ctx: AdapterContext) -> list[Draft]:
        if isinstance(drafts_or_exc, Exception):
            raise drafts_or_exc
        return list(drafts_or_exc)

    return b.build(
        [PERSON],
        [spec or _spec()],
        FakeHttp({}),
        today=TODAY,
        previous=previous or {},
        previous_coverage={},
        log=Log(),
        roster_check=False,
        adapter_resolver=lambda _name: adapter,
        **kw,
    )


def test_record_ids_are_deterministic_and_repeats_are_kept() -> None:
    one = _build([_draft("a"), _draft("a"), _draft("b")])
    two = _build([_draft("a"), _draft("a"), _draft("b")])
    assert [r.record_id for r in one.records] == [r.record_id for r in two.records]
    assert [r.locator for r in one.records] == ["a", "a#2", "b"]
    assert one.records == two.records
    assert one.coverage == two.coverage


def test_term_assignment_prefers_head_of_government_unless_hinted() -> None:
    t = _build([_draft("a"), _draft("b", office="member"), _draft("c", event_date=date(2019, 1, 1))])
    offices = {r.locator: (r.office, r.term_id) for r in t.records}
    assert offices["a"] == ("premier", "pol:on:jane-doe:premier:2020-01-01")
    assert offices["b"] == ("member", "pol:on:jane-doe:member:2018-06-07")
    assert offices["c"][0] == "member"  # before the premiership began


def test_non_government_urls_are_quarantined() -> None:
    t = _build([_draft("a", source_url="https://example.com/x.csv"), _draft("b")])
    assert [r.locator for r in t.records] == ["b"]
    assert t.coverage[0].quarantined == 1
    assert "non_government_source_url" in (t.coverage[0].reason or "")


def test_failure_keeps_previous_snapshot_as_stale() -> None:
    first = _build([_draft("a"), _draft("b")])
    again = _build(SourceShapeError("layout changed"), previous={"on.x": first.records})
    assert again.records == first.records
    assert again.coverage[0].status == "stale"
    assert "layout changed" in (again.coverage[0].reason or "")
    fresh = _build(FetchError("https://www.ontario.ca/data", 503, "down"))
    assert fresh.records == [] and fresh.coverage[0].status == "error"


def test_shrink_guard() -> None:
    first = _build([_draft(str(i)) for i in range(20)])
    shrunk = _build([_draft("1")], previous={"on.x": first.records})
    assert shrunk.coverage[0].status == "stale" and len(shrunk.records) == 20
    allowed = _build([_draft("1")], previous={"on.x": first.records}, allow_shrink=True)
    assert allowed.coverage[0].status == "ingested" and len(allowed.records) == 1


def test_declared_status_and_empty_source_wording() -> None:
    t = _build([], spec=_spec(status="not_published", adapter=None, reason="Not published."))
    assert t.coverage[0].status == "not_published" and t.coverage[0].reason == "Not published."
    empty = _build([])
    assert empty.coverage[0].status == "ingested"
    assert "no records naming Jane Doe" in (empty.coverage[0].reason or "")


def test_roster_check() -> None:
    ok = FakeHttp({PERSON.check_url: "<p>Premier Jane Doe</p>"})
    assert b.check_roster(ok, [PERSON], Log()) == {"jane-doe": "verified"}
    down = FakeHttp({PERSON.check_url: FetchError(PERSON.check_url, 503, "down")})
    assert b.check_roster(down, [PERSON], Log()) == {"jane-doe": "unreachable"}
    with pytest.raises(b.RosterCheckError):
        b.check_roster(FakeHttp({PERSON.check_url: "<p>Premier Someone Else</p>"}), [PERSON], Log())


@pytest.mark.parametrize(
    ("raw", "want"),
    [("$1,234.50", "1234.50"), ("1 234,50 $", "1234.50"), ("(12.00)", "-12.00"), ("", None)],
)
def test_money(raw: str, want: str | None) -> None:
    got = money(raw)
    assert (str(got.quantize(Decimal("0.01"))) if got is not None else None) == want


@pytest.mark.parametrize(
    "url",
    [
        "https://www.ontario.ca/x",
        "https://www.ourcommons.ca/x",
        "https://open.canada.ca/x",
        "https://www.elections.ca/x",
    ],
)
def test_government_urls(url: str) -> None:
    assert registry.is_government_url(url)


@pytest.mark.parametrize(
    "url", ["https://example.com", "https://ontario.ca.evil.com/x", "http://openparliament.ca/x"]
)
def test_non_government_urls(url: str) -> None:
    assert not registry.is_government_url(url)


def test_checked_in_registry_validates() -> None:
    """Every leader x category has a source entry; every active source has
    a resolvable adapter and a government URL; non-active ones say why."""
    d = registry.default_sources_dir()
    people = registry.load_roster(d)
    specs = registry.load_sources(d)
    assert registry.validate(people, specs) == []
    assert len(people) == 14
    for p in people:
        assert {s.category for s in specs if s.person == p.slug} == set(CATEGORIES), p.slug


def test_unexpected_adapter_exception_marks_the_source_not_the_run() -> None:
    t = _build(RuntimeError("pypdf: stream ended unexpectedly"))
    assert t.coverage[0].status == "error"
    assert "RuntimeError" in (t.coverage[0].reason or "")


def test_bundled_intermediates_load() -> None:
    from curate.clients.http import CERTS_DIR, tls_context

    assert list(CERTS_DIR.glob("*.pem"))
    assert tls_context().cert_store_stats()["x509"] > 0


def test_http_403_is_blocked_not_error() -> None:
    t = _build(FetchError("https://www2.gov.bc.ca/x", 403, "Forbidden"))
    assert t.coverage[0].status == "blocked"
    assert "refused" in (t.coverage[0].reason or "")
