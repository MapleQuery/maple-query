"""Federal sources for the Prime Minister.

- TBS proactive disclosure (travel, hospitality) via `federal_disclosure_rows`:
  the one seam that reads Team B's `facts.*` mirror when it exists and
  the open.canada.ca CKAN DataStore otherwise (same rows, same columns).
- House of Commons: member expenditure reports (ourcommons.ca CSV per
  quarter), member votes (ourcommons XML), bills sponsored (LEGISinfo JSON).
- Ethics Commissioner public registry (HTML search, gifts/declarations).
- Elections Canada contributions (od_cntrbtn_audt_e.zip), aggregated per
  return; individual donors are never named.
"""

from __future__ import annotations

import csv
import hashlib
import html as htmllib
import io
import json
import re
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from collections.abc import Iterator
from decimal import Decimal
from typing import Any

from curate.core.politicians.adapters._common import parse_date, strip_tags
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money

CKAN = "https://open.canada.ca/data/en/api/3/action/datastore_search"
TRAVEL_RESOURCE = "8282db2a-878f-475c-af10-ad56aa8fa72c"
HOSPITALITY_RESOURCE = "7b301f1a-2a7a-48bd-9ea9-e0ac4a5313ed"
TRAVEL_DATASET = "https://open.canada.ca/data/en/dataset/009f9a49-c2d9-4d29-a6d4-1a228da335ce"
HOSPITALITY_DATASET = "https://open.canada.ca/data/en/dataset/b9f51ef4-4605-4ef2-8231-62a2edda1b54"


# ── TBS proactive disclosure ──


def federal_disclosure_rows(
    ctx: AdapterContext, kind: str, *, names: list[str], owner_org: str
) -> list[dict[str, Any]]:
    """Every travel/hospitality row filed under one of `names` by
    `owner_org`. The single place to switch to `facts.*` (Team B's
    nightly mirror of the same CKAN tables) once it ships; until then it
    pages the CKAN DataStore with exact-match filters (no full-text)."""
    resource = TRAVEL_RESOURCE if kind == "travel" else HOSPITALITY_RESOURCE
    rows: list[dict[str, Any]] = []
    for name in names:
        offset = 0
        while True:
            got = ctx.http.get(
                CKAN,
                params={
                    "resource_id": resource,
                    "filters": json.dumps({"owner_org": owner_org, "name": name}),
                    "limit": 1000,
                    "offset": offset,
                    "sort": "_id",
                },
            ).json()
            if not got.get("success"):
                raise SourceShapeError(f"CKAN datastore_search failed: {got.get('error')}")
            result = got["result"]
            page = result["records"]
            rows.extend(page)
            offset += len(page)
            if not page or offset >= int(result.get("total", 0)):
                break
    return rows


def _tbs(ctx: AdapterContext, kind: str) -> list[Draft]:
    rows = federal_disclosure_rows(ctx, kind, names=ctx.names, owner_org=str(ctx.param("owner_org")))
    dataset = TRAVEL_DATASET if kind == "travel" else HOSPITALITY_DATASET
    resource = TRAVEL_RESOURCE if kind == "travel" else HOSPITALITY_RESOURCE
    out: list[Draft] = []
    for r in rows:
        ref = str(r.get("ref_number") or "")
        try:
            amount = money(r.get("total"))
            start = parse_date(r.get("start_date"))
            end = parse_date(r.get("end_date"))
        except ValueError as exc:
            ctx.quarantine(f"unparseable:{exc}", ref)
            continue
        if not ref:
            ctx.quarantine("no_ref_number", str(r.get("_id")))
            continue
        if kind == "travel":
            title = str(r.get("purpose_en") or "Travel")
            loc = ", ".join(
                x
                for x in (r.get("destination_en"), r.get("destination_2_en"), r.get("destination_other_en"))
                if x
            )
            details = {
                k: r.get(k) for k in ("airfare", "other_transport", "lodging", "meals", "other_expenses")
            }
            counterparty = None
        else:
            title = str(r.get("description_en") or "Hospitality")
            loc = str(r.get("location_en") or "")
            details = {k: r.get(k) for k in ("employee_attendees", "guest_attendees")}
            counterparty = ", ".join(x for x in (r.get("vendor_en"), r.get("vendor_2_en")) if x) or None
        details.update(
            {"ref_number": ref, "title": r.get("title_en"), "comments": r.get("additional_comments_en")}
        )
        out.append(
            Draft(
                record_type=kind,
                title=title,
                source_url=f"{dataset}/resource/{resource}",
                locator=ref,
                extraction="json",
                event_date=start,
                period_start=start,
                period_end=end,
                amount=amount,
                location=loc or None,
                counterparty=counterparty,
                details=details,
                office=str(ctx.param("office", "prime_minister")),
            )
        )
    return out


def tbs_travel(ctx: AdapterContext) -> list[Draft]:
    return _tbs(ctx, "travel")


def tbs_hospitality(ctx: AdapterContext) -> list[Draft]:
    return _tbs(ctx, "hospitality")


# ── House of Commons member expenditures ──

_QUARTER = re.compile(
    r'aria-label="[^"]*?From\s+([A-Z][a-z]+ \d{1,2}, \d{4}) to ([A-Z][a-z]+ \d{1,2}, \d{4})[^"]*"\s+'
    r'href="(/proactivedisclosure/en/members/(\d{4})/([1-4])\?summaryId=[0-9a-f-]+)"',
    re.I,
)
_CSV = re.compile(r'href="/proactivedisclosure/en/members/([0-9a-f-]+)/csv"', re.I)
HOUSE = "https://www.ourcommons.ca"


def house_member_expenses(ctx: AdapterContext) -> list[Draft]:
    page = ctx.http.get(f"{HOUSE}/ProactiveDisclosure/en/members").text()
    quarters = {
        (int(y), int(q)): (s, e, path) for s, e, path, y, q in _QUARTER.findall(htmllib.unescape(page))
    }
    if not quarters:
        raise SourceShapeError("members page links no quarters")
    since = parse_date(ctx.param("since"))
    out: list[Draft] = []
    for (fy, q), (s, e, path) in sorted(quarters.items()):
        start, end = parse_date(s), parse_date(e)
        assert start is not None and end is not None
        if since and end < since:
            continue
        qpage = ctx.http.get(f"{HOUSE}{path}").text()
        link = _CSV.search(qpage)
        if not link:
            ctx.quarantine("quarter_without_csv", path)
            continue
        # The site serves this link in either case ("ProactiveDisclosure" /
        # "proactivedisclosure") from one request to the next; build it in one
        # form so a rerun over the same file writes the same row.
        url = f"{HOUSE}/ProactiveDisclosure/en/members/{link.group(1).lower()}/csv"
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        for row in csv.DictReader(io.StringIO(got.text())):
            if not ctx.matches(row.get("Name")):
                continue
            fy_label = f"{fy - 1}-{str(fy)[2:]}"
            for col in ("Salaries", "Travel", "Hospitality", "Contracts"):
                try:
                    amount = money(row.get(col))
                except ValueError:
                    ctx.quarantine("bad_amount", f"{url} {col}")
                    continue
                out.append(
                    Draft(
                        record_type=f"member_office_{col.lower()}",
                        title=f"House of Commons office expenditures: {col.lower()} ({fy_label} Q{q})",
                        source_url=url,
                        locator=f"{fy}Q{q}:{col}",
                        extraction="csv",
                        period_start=start,
                        period_end=end,
                        fiscal_year=fy_label,
                        amount=amount,
                        details={"constituency": row.get("Constituency"), "caucus": row.get("Caucus")},
                        sha256=got.sha256,
                        office="member",
                    )
                )
    return out


# ── House of Commons votes (ourcommons XML) ──


def house_votes(ctx: AdapterContext) -> list[Draft]:
    pid = str(ctx.param("person_id"))
    slug = str(ctx.param("member_slug"))
    url = f"{HOUSE}/members/en/{slug}({pid})/votes/xml"
    got = ctx.http.get(url, archive_as=ctx.archive_key())
    try:
        root = ET.fromstring(got.body)
    except ET.ParseError as exc:
        raise SourceShapeError(f"votes XML did not parse: {exc}") from exc
    out: list[Draft] = []
    for v in root.iter("MemberVote"):
        g = {c.tag: (c.text or "") for c in v}
        if g.get("PersonId") != pid:
            continue
        parl, sess, num = g.get("ParliamentNumber"), g.get("SessionNumber"), g.get("DecisionDivisionNumber")
        try:
            when = parse_date(g.get("DecisionEventDateTime", "")[:10])
        except ValueError:
            ctx.quarantine("bad_date", f"{parl}-{sess}-{num}")
            continue
        out.append(
            Draft(
                record_type="vote",
                title=g.get("DecisionDivisionSubject", ""),
                source_url=f"{HOUSE}/members/en/votes/{parl}/{sess}/{num}",
                locator=f"{parl}-{sess}-{num}",
                extraction="xml",
                event_date=when,
                counterparty=g.get("DecisionResultName"),
                details={
                    "vote": g.get("VoteValueName"),
                    "bill": g.get("BillNumberCode") or None,
                    "yeas": g.get("DecisionDivisionNumberOfYeas"),
                    "nays": g.get("DecisionDivisionNumberOfNays"),
                    "paired": g.get("DecisionDivisionNumberOfPaired"),
                    "division": num,
                },
                sha256=got.sha256,
                office="member",
            )
        )
    return out


# ── LEGISinfo bills sponsored ──


def legisinfo_bills(ctx: AdapterContext) -> list[Draft]:
    pid = int(ctx.param("person_id"))
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        url = f"https://www.parl.ca/legisinfo/en/bills/json?parlsession={session}"
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        bills = got.json()
        if not isinstance(bills, list):
            raise SourceShapeError("LEGISinfo did not return a list")
        for b in bills:
            if b.get("SponsorPersonId") != pid:
                continue
            code = b.get("NumberCode")
            intro = b.get("PassedHouseFirstReadingDateTime") or b.get("PassedSenateFirstReadingDateTime")
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"{code}: {b.get('LongTitleEn')}",
                    source_url=f"https://www.parl.ca/legisinfo/en/bill/{session}/{str(code).lower()}",
                    locator=f"{session}:{code}",
                    extraction="json",
                    event_date=parse_date(str(intro)[:10]) if intro else None,
                    counterparty=b.get("StatusNameEn"),
                    details={"status": b.get("StatusNameEn"), "royal_assent": b.get("ReceivedRoyalAssent")},
                    sha256=got.sha256,
                )
            )
    return out


# ── Ethics Commissioner public registry ──

_DETAIL = re.compile(r'href="(/en/public-registry/Details\?declarationId=([0-9A-Fa-f-]+))">([^<]+)</a>')
_CLIENT = re.compile(r'href="/en/client\?clientId=[^"]+"><strong>([^<]+)</strong>')
_DL = re.compile(r'<dt class="col-sm-3">(.*?)</dt>\s*<dd class="col-sm-9">(.*?)</dd>', re.S)
_DISCLOSED = re.compile(r"Disclosed on ([A-Z][a-z]+ \d{1,2}, \d{4})")
ETHICS = "https://www.ethicscanada.ca"


def ethics_registry(ctx: AdapterContext) -> list[Draft]:
    query = str(ctx.param("query"))
    out: list[Draft] = []
    seen_pages: set[str] = set()
    for page_no in range(1, int(ctx.param("max_pages", 30)) + 1):
        url = f"{ETHICS}/en/public-registry?q={urllib.parse.quote(query)}&p={page_no}"
        got = ctx.http.get(url)
        body = got.text()
        digest = hashlib.sha256(body.encode()).hexdigest()
        if digest in seen_pages:
            break
        seen_pages.add(digest)
        cards = body.split('<div class="card h-100 shadow-sm')[1:]
        found = 0
        for card in cards:
            det = _DETAIL.search(card)
            who = _CLIENT.search(card)
            if not det or not who:
                continue
            if not ctx.matches(htmllib.unescape(who.group(1))):
                continue
            found += 1
            fields = {strip_tags(k): strip_tags(v) for k, v in _DL.findall(card)}
            kind = strip_tags(det.group(3))
            disclosed = _DISCLOSED.search(card)
            when_raw = fields.get("Gift received date") or fields.get("Date")
            try:
                event = parse_date(when_raw) if when_raw else None
                disc = parse_date(disclosed.group(1)) if disclosed else None
            except ValueError:
                ctx.quarantine("bad_date", det.group(2))
                continue
            is_gift = "gift" in kind.lower()
            title = fields.get("Nature") or fields.get("Description") or kind
            out.append(
                Draft(
                    record_type="gift" if is_gift else "ethics_declaration",
                    title=f"{kind}: {title}" if not is_gift else title,
                    source_url=f"{ETHICS}{htmllib.unescape(det.group(1))}",
                    locator=det.group(2).upper(),
                    extraction="html",
                    event_date=event or disc,
                    counterparty=fields.get("Source"),
                    details={"declaration_type": kind, "disclosed_on": disc, **fields},
                )
            )
        if found == 0 or f'data-page="{page_no + 1}"' not in body:
            break
    return out


# ── Elections Canada contributions ──

EC_ZIP = "https://www.elections.ca/fin/oda/od_cntrbtn_de_e.zip"


def _ec_rows(path: Any) -> Iterator[dict[str, str]]:
    with zipfile.ZipFile(path) as zf:
        members = [n for n in zf.namelist() if n.lower().endswith(".csv")]
        if not members:
            raise SourceShapeError("Elections Canada archive has no CSV")
        for m in members:
            with zf.open(m) as raw:
                text = io.TextIOWrapper(raw, encoding="utf-8-sig", errors="replace", newline="")
                yield from csv.DictReader(text)


def elections_canada_contributions(ctx: AdapterContext) -> list[Draft]:
    """Totals per (return, contributor type) for returns filed by the
    person as candidate / contestant. Donor names are never kept."""
    dl = ctx.http.download(str(ctx.param("url", EC_ZIP)), archive_as=ctx.archive_key())
    groups: dict[tuple[str, str, str, str, str, str, str, str], dict[str, Any]] = defaultdict(
        lambda: {"n": 0, "mon": Decimal(0), "non": Decimal(0), "first": None, "last": None}
    )
    try:
        for row in _ec_rows(dl.path):
            entity = row.get("Political Entity", "")
            if entity not in ("Candidates", "Leadership contestants", "Nomination contestants"):
                continue
            full = f"{row.get('Recipient last name', '')}, {row.get('Recipient first name', '')}"
            if not (ctx.matches(full) or ctx.matches(row.get("Recipient"))):
                continue
            key = (
                entity,
                row.get("Recipient ID", ""),
                row.get("Electoral event", ""),
                row.get("Electoral District", ""),
                row.get("Political Party of Recipient", ""),
                row.get("Fiscal/Election date", ""),
                row.get("Financial Report", ""),
                row.get("Contributor type", ""),
            )
            g = groups[key]
            try:
                g["mon"] += money(row.get("Monetary amount")) or Decimal(0)
                g["non"] += money(row.get("Non-Monetary amount")) or Decimal(0)
                got = parse_date(row.get("Contribution Received date"))
            except ValueError:
                ctx.quarantine("bad_amount_or_date", "|".join(key))
                continue
            g["n"] += 1
            if got and got > ctx.today:
                # Typo'd receipt dates exist in the file (e.g. 2028 for a
                # 2025 contest): keep the amount, don't let it set the range.
                ctx.quarantine("future_received_date", "|".join(key))
                got = None
            if got:
                g["first"] = min(g["first"] or got, got)
                g["last"] = max(g["last"] or got, got)
    finally:
        dl.path.unlink(missing_ok=True)
    out: list[Draft] = []
    for key, g in sorted(groups.items()):
        entity, _rid, event, district, party, report_date, report, ctype = key
        try:
            rdate = parse_date(report_date)
        except ValueError:
            rdate = None
        out.append(
            Draft(
                record_type="contributions_summary",
                title=f"{entity[:-1]} return, {event or _event_fallback(entity, party, report_date)}: "
                f"contributions from {ctype or 'contributors'}" + (f" ({report})" if report else ""),
                source_url="https://www.elections.ca/content.aspx?section=fin&dir=oda&document=index&lang=e",
                locator=hashlib.sha256("|".join(key).encode()).hexdigest()[:24],
                extraction="csv",
                event_date=rdate,
                period_start=g["first"],
                period_end=g["last"],
                amount=g["mon"],
                # Leadership campaigns file weekly reports that overlap the
                # final return: those totals must never be added together.
                is_cumulative=entity == "Leadership contestants",
                counterparty=ctype or None,
                location=district or None,
                details={
                    "political_entity": entity,
                    "electoral_event": event,
                    "financial_report": report,
                    "party": party,
                    "contribution_count": g["n"],
                    "non_monetary_total": str(g["non"]),
                    "file": str(ctx.param("url", EC_ZIP)),
                    "note": "Totals per return. Weekly leadership reports overlap the final return.",
                },
                sha256=dl.sha256,
                # A candidate return is for the seat; a leadership return is
                # for neither office, so it stays unassigned.
                office="member" if entity != "Leadership contestants" else None,
            )
        )
    return out


def _event_fallback(entity: str, party: str, report_date: str) -> str:
    if entity == "Leadership contestants":
        return f"{party} leadership contest ({report_date[:4]})".strip()
    return f"event of {report_date}" if report_date else "unnamed event"


# ── Contracts over $10,000 (department of the head of government) ──

CONTRACTS_RESOURCE = "fac950c0-00d5-4ec1-a4d3-9cbebf98a305"
CONTRACTS_DATASET = "https://open.canada.ca/data/en/dataset/d8f85d91-7dec-4fd1-8055-483b77225d8b"


def department_contracts(ctx: AdapterContext) -> list[Draft]:
    """Contracts reported by `owner_org` since `since`, newest first,
    paged until older than `since`. Department spending, labelled as such:
    never 'the premier/PM spent'."""
    owner = str(ctx.param("owner_org"))
    since = parse_date(ctx.param("since"))
    label = str(ctx.param("label"))
    out: list[Draft] = []
    offset = 0
    while True:
        got = ctx.http.get(
            CKAN,
            params={
                "resource_id": CONTRACTS_RESOURCE,
                "filters": json.dumps({"owner_org": owner}),
                "sort": "contract_date desc, reference_number asc",
                "limit": 1000,
                "offset": offset,
            },
        ).json()
        if not got.get("success"):
            raise SourceShapeError(f"CKAN datastore_search failed: {got.get('error')}")
        page = got["result"]["records"]
        if not page:
            break
        offset += len(page)
        stop = False
        for r in page:
            ref = str(r.get("reference_number") or "")
            try:
                when = parse_date(r.get("contract_date"))
                value = money(r.get("contract_value"))
            except ValueError:
                ctx.quarantine("bad_date_or_value", ref)
                continue
            if since and (when is None or when < since):
                stop = True
                continue
            out.append(
                Draft(
                    record_type="contract",
                    title=str(r.get("description_en") or "Contract"),
                    source_url=f"{CONTRACTS_DATASET}/resource/{CONTRACTS_RESOURCE}",
                    locator=ref or f"id:{r.get('_id')}",
                    extraction="json",
                    event_date=when,
                    amount=value,
                    counterparty=r.get("vendor_name"),
                    details={
                        "buying_department": label,
                        "reference_number": ref,
                        "original_value": r.get("original_value"),
                        "amendment_value": r.get("amendment_value"),
                        "reporting_period": r.get("reporting_period"),
                        "solicitation_procedure": r.get("solicitation_procedure"),
                        "note": "Department contract, not personal spending.",
                    },
                    office=None,
                )
            )
        if stop:
            break
    return out
