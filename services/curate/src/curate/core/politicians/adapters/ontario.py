"""Ontario sources for the Premier (Doug Ford).

- Treasury Board travel, meal and hospitality (TMH) disclosure: one JSON
  per fiscal year at files.ontario.ca/pd_annual_en/{FY}/fiscal.json,
  per claim. Filtered to the Office of the Premier and the exact name.
- Public Accounts detailed schedule of payments (data.ontario.ca CSV per
  fiscal year): the Premier's own salary and travel totals, and the
  Office of the Premier's payments to suppliers (department spending).
- Legislative Assembly member page: recorded votes (current session)
  and bills the member introduced.
- Elections Ontario EFRS contributions API, aggregated per return
  (contributor names are never kept).
- Integrity Commissioner public disclosure statements (ASP.NET form).
"""

from __future__ import annotations

import hashlib
import html as htmllib
import re
import time
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any

from curate.clients.http import FetchError
from curate.core.politicians.adapters._common import csv_rows, parse_date, strip_tags
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money


def _h(*parts: Any, n: int = 12) -> str:
    return hashlib.sha256("\x1f".join(str(p) for p in parts).encode()).hexdigest()[:n]


def _fy_label(start_year: int) -> str:
    return f"{start_year}-{str(start_year + 1)[2:]}"


# ── TMH per-claim disclosure ──

TMH = "https://files.ontario.ca/pd_annual_en/{year}/fiscal.json"
TMH_COLUMNS = (
    "name",
    "title",
    "type",
    "ministry",
    "purpose",
    "start_date",
    "end_date",
    "destination",
    "attendees",
    "other_attendees",
    "air_fare",
    "other_transportation",
    "accommodation",
    "meals",
    "incidentals",
    "subtotal",
    "hospitality",
    "other_expenses",
    "total",
    "month",
)


def tmh_expenses(ctx: AdapterContext) -> list[Draft]:
    """Every TMH claim filed under the person's exact name in the
    Premier's office, fiscal years `first_year`..now. The newest year may
    not exist yet (403/404): that year is skipped, never an error."""
    first = int(ctx.param("first_year", 2018))
    ministry = str(ctx.param("ministry", "Office of the Premier"))
    last = ctx.today.year if ctx.today.month >= 4 else ctx.today.year - 1
    out: list[Draft] = []
    for year in range(first, last + 1):
        url = TMH.format(year=year)
        try:
            got = ctx.http.get(url, archive_as=ctx.archive_key())
        except FetchError as exc:
            if year >= last - 1 and exc.status in (403, 404):
                ctx.notes.append(f"{url}: not published yet ({exc.status})")
                continue
            raise
        try:
            rows = got.json()["aaData"]
        except (ValueError, KeyError, TypeError) as exc:
            raise SourceShapeError(f"{url}: no aaData array ({exc})") from exc
        for raw in rows:
            if not isinstance(raw, list) or len(raw) < len(TMH_COLUMNS):
                ctx.quarantine("short_row", url)
                continue
            r = dict(zip(TMH_COLUMNS, raw, strict=False))
            if not ctx.matches(r["name"]) or str(r["ministry"]).strip() != ministry:
                continue
            if str(r.get("title") or "").strip() != "Minister":
                # Same name, but the row's role is staff ("Staff to Minister",
                # "Provided support to the Premier"): not his own claim.
                ctx.quarantine("name_match_but_staff_role", f"{year}:{r['start_date']}")
                continue
            key = f"{year}:{r['start_date']}:{r['end_date']}:" + _h(
                r["purpose"], r["destination"], r["total"], r["air_fare"], r["accommodation"], r["meals"]
            )
            try:
                start = parse_date(r["start_date"])
                end = parse_date(r["end_date"])
                total = money(r["total"])
                hosp = money(r["hospitality"]) or Decimal(0)
                sub = money(r["subtotal"]) or Decimal(0)
            except ValueError as exc:
                ctx.quarantine(f"unparseable:{exc}", key)
                continue
            kind = "hospitality" if hosp > 0 and sub == 0 else "travel"
            out.append(
                Draft(
                    record_type=kind,
                    title=str(r["purpose"] or "Travel, meal and hospitality expense").strip(),
                    source_url=url,
                    locator=key,
                    extraction="json",
                    event_date=start,
                    period_start=start,
                    period_end=end,
                    fiscal_year=_fy_label(year),
                    amount=total,
                    location=r["destination"] or None,
                    details={
                        k: r[k]
                        for k in (
                            "title",
                            "ministry",
                            "attendees",
                            "other_attendees",
                            "air_fare",
                            "other_transportation",
                            "accommodation",
                            "meals",
                            "incidentals",
                            "hospitality",
                            "other_expenses",
                        )
                    },
                    sha256=got.sha256,
                    office="premier",
                )
            )
    return out


# ── Public Accounts detailed schedule of payments ──

CKAN_ON = "https://data.ontario.ca/api/3/action/package_show"
PA_PACKAGE = "public-accounts-detailed-schedule-of-payments"
_FY = re.compile(r"(20\d{2})\s*-\s*(\d{2,4})")


def _pa_files(ctx: AdapterContext) -> list[tuple[int, str]]:
    """(fiscal start year, English CSV URL) per year >= `since_year`."""
    got = ctx.http.get(CKAN_ON, params={"id": str(ctx.param("package", PA_PACKAGE))}).json()
    if not got.get("success"):
        raise SourceShapeError(f"data.ontario.ca package_show failed: {got.get('error')}")
    since = int(ctx.param("since_year", 2018))
    by_year: dict[int, list[str]] = defaultdict(list)
    for res in got["result"].get("resources", []):
        url = str(res.get("url") or "")
        if str(res.get("format", "")).upper() != "CSV" or re.search(r"[-_]fr\.csv$", url, re.I):
            continue
        m = _FY.search(str(res.get("name") or "")) or _FY.search(url)
        if not m or int(m[1]) < since:
            continue
        by_year[int(m[1])].append(url)
    out = []
    for year, urls in sorted(by_year.items()):
        # Prefer the file named "-en.csv" when a year lists more than one.
        urls.sort(key=lambda u: (not re.search(r"[-_]en\.csv$", u, re.I), u))
        out.append((year, urls[0]))
    if not out:
        raise SourceShapeError("Public Accounts package lists no English CSV since " + str(since))
    return out


def _pa_rows(ctx: AdapterContext, url: str) -> tuple[list[dict[str, str]], str]:
    got = ctx.http.get(url, archive_as=ctx.archive_key())
    rows = [{k.strip().lower(): v for k, v in r.items()} for r in csv_rows(got.text())]
    if rows and not {"ministry", "category", "recipient"} <= set(rows[0]):
        raise SourceShapeError(f"{url}: unexpected columns {sorted(rows[0])}")
    return rows, got.sha256


def _amount(row: dict[str, str]) -> Decimal | None:
    for k in ("amount $", "amount$", "amount"):
        if k in row:
            return money(row[k])
    raise ValueError("no amount column")


def public_accounts_premier(ctx: AdapterContext) -> list[Draft]:
    """The person's own lines in the Office of the Premier's Public
    Accounts schedule: salary (statutory) and annual travel total. The
    travel total repeats the per-claim TMH rows, so it is cumulative."""
    ministry = str(ctx.param("ministry", "Office Of The Premier")).casefold()
    out: list[Draft] = []
    for year, url in _pa_files(ctx):
        rows, sha = _pa_rows(ctx, url)
        for r in rows:
            if r.get("ministry", "").casefold() != ministry or not ctx.matches(r.get("recipient")):
                continue
            cat = r.get("category", "")
            detail = r.get("payment detail", "")
            loc = f"{year}:{cat}:{detail}:{r.get('additional detail', '')}"
            try:
                amount = _amount(r)
            except ValueError:
                ctx.quarantine("bad_amount", loc)
                continue
            travel = cat.lower().startswith("travel")
            what = "Travel expenses paid (annual total)" if travel else (detail or cat)
            out.append(
                Draft(
                    record_type="travel_annual_total" if travel else "salary",
                    title=f"{what}, {_fy_label(year)} (Public Accounts)",
                    source_url=url,
                    locator=loc,
                    extraction="csv",
                    period_start=date(year, 4, 1),
                    period_end=date(year + 1, 3, 31),
                    fiscal_year=_fy_label(year),
                    amount=amount,
                    is_cumulative=travel,
                    details={
                        "ministry": r.get("ministry"),
                        "category": cat,
                        "payment_detail": detail,
                        "statutory": r.get("statutory"),
                        "additional_detail": r.get("additional detail"),
                        "note": "Annual total; per-claim travel is in the TMH disclosure."
                        if travel
                        else None,
                    },
                    sha256=sha,
                    office="premier",
                )
            )
    return out


def public_accounts_contracts(ctx: AdapterContext) -> list[Draft]:
    """Payments to suppliers by the Premier's ministries (Public Accounts
    'Other Payments' lines, $50,000+ named; smaller ones as one total).
    Department spending, not the Premier's personal spending."""
    ministries = {str(m).casefold() for m in ctx.param("ministries", ["Office Of The Premier"])}
    categories = {str(c).casefold() for c in ctx.param("categories", ["Other Payments"])}
    out: list[Draft] = []
    for year, url in _pa_files(ctx):
        rows, sha = _pa_rows(ctx, url)
        for r in rows:
            if r.get("ministry", "").casefold() not in ministries:
                continue
            if r.get("category", "").casefold() not in categories:
                continue
            recipient = r.get("recipient", "")
            loc = f"{year}:{r.get('ministry')}:{r.get('category')}:{r.get('payment detail', '')}:{recipient}"
            try:
                amount = _amount(r)
            except ValueError:
                ctx.quarantine("bad_amount", loc)
                continue
            out.append(
                Draft(
                    record_type="supplier_payment",
                    title=f"Payment to {recipient} ({r.get('ministry')}, {_fy_label(year)})",
                    source_url=url,
                    locator=loc,
                    extraction="csv",
                    period_start=date(year, 4, 1),
                    period_end=date(year + 1, 3, 31),
                    fiscal_year=_fy_label(year),
                    amount=amount,
                    counterparty=recipient or None,
                    details={
                        "buying_department": r.get("ministry"),
                        "category": r.get("category"),
                        "payment_detail": r.get("payment detail"),
                        "note": "Department contract, not personal spending. Public Accounts "
                        "payments for the fiscal year (not contract awards).",
                    },
                    sha256=sha,
                    office=None,
                )
            )
    return out


# ── Legislative Assembly member page: votes and bills ──

OLA = "https://www.ola.org"
_VOTE = re.compile(
    r'<div class="mpp-vote-record en">\s*<div class="vote-cast">\s*(.*?)</div>\s*'
    r'<div class="vote-title">\s*<a href="([^"]+)"[^>]*>(.*?)</a>\s*</div>\s*'
    r'<div class="vote-subtitle">(.*?)</div>\s*<div class="vote-date">(.*?)</div>',
    re.S,
)
_BILL_LINK = re.compile(
    r'<a href="(/en/legislative-business/bills/parliament-(\d+)/session-(\d+)/bill-(\d+[a-z]?))"'
    r"[^>]*>(.*?)</a>",
    re.S,
)


def _ola_get(ctx: AdapterContext, url: str) -> Any:
    pause = float(ctx.param("pause_s", 0))
    if pause:
        time.sleep(pause)
    return ctx.http.get(url)


def ola_votes(ctx: AdapterContext) -> list[Draft]:
    """Recorded division votes on the member page (current session),
    following its 'Load more' pages."""
    slug = str(ctx.param("member_slug"))
    base = f"{OLA}/en/members/all/{slug}"
    out: list[Draft] = []
    seen: set[str] = set()
    for page in range(int(ctx.param("max_pages", 30))):
        url = base if page == 0 else f"{base}?page={page}"
        body = _ola_get(ctx, url).text()
        if page == 0 and "member-votes" not in body:
            raise SourceShapeError(f"{url}: no votes section")
        found = 0
        for cast, href, title, sub, when in _VOTE.findall(body):
            href = htmllib.unescape(href)
            if href in seen:
                continue
            seen.add(href)
            found += 1
            vote = strip_tags(re.sub(r"<span.*?</span>", "", cast, flags=re.S))
            try:
                d = parse_date(strip_tags(when))
            except ValueError:
                ctx.quarantine("bad_date", href)
                continue
            out.append(
                Draft(
                    record_type="vote",
                    title=f"{strip_tags(title)}: {strip_tags(sub)}",
                    source_url=f"{OLA}{href}",
                    locator=href.rsplit("/", 3)[-3] + "/" + href.rsplit("/", 1)[-1],
                    extraction="html",
                    event_date=d,
                    details={"vote": vote, "motion": strip_tags(sub)},
                    office="member",
                )
            )
        if found == 0 or 'rel="next"' not in body:
            break
    return out


def ola_bills(ctx: AdapterContext) -> list[Draft]:
    """Bills the member introduced in the current session (member page),
    each confirmed on its bill page (sponsor named exactly)."""
    slug = str(ctx.param("member_slug"))
    body = _ola_get(ctx, f"{OLA}/en/members/all/{slug}").text()
    start = body.find("member-bills")
    if start < 0:
        raise SourceShapeError("member page has no bills section")
    end = body.find("member-motions", start)
    section = body[start : end if end > 0 else len(body)]
    out: list[Draft] = []
    for path, parl, sess, num, text in sorted(set(_BILL_LINK.findall(section))):
        url = f"{OLA}{path}"
        page = _ola_get(ctx, url).text()
        flat = strip_tags(re.sub(r"<(script|style)\b.*?</\1>", " ", page, flags=re.S))
        # The bill page names its sponsor as "Ford, Hon. Doug (Premier)".
        if not any(f"{n} (" in flat for n in ctx.names):
            ctx.quarantine("sponsor_not_named_on_bill_page", url)
            continue
        first = re.search(r"([A-Z][a-z]+ \d{1,2}, \d{4}) First Reading", flat)
        status = re.search(r"Current status:\s*(.+?)\s{2,}|Current status:\s*([^.]+?) Please select", flat)
        out.append(
            Draft(
                record_type="bill_sponsored",
                title=strip_tags(text),
                source_url=url,
                locator=f"{parl}-{sess}:{num}",
                extraction="html",
                event_date=parse_date(first[1]) if first else None,
                details={"status": (status[1] or status[2]).strip() if status else None},
                office=None,
            )
        )
    return out


# ── Elections Ontario contributions (aggregated) ──

EO_API = "https://finances.elections.on.ca/api/contributions/search"
EO_PAGE = "https://finances.elections.on.ca/en/contributions"


def elections_ontario_contributions(ctx: AdapterContext) -> list[Draft]:
    """Totals per campaign return filed by the person (candidate,
    leadership contestant). Contributor names are read only to be
    counted; they are never stored."""
    groups: dict[tuple[str, ...], dict[str, Any]] = defaultdict(lambda: {"n": 0, "total": Decimal(0)})
    # One query naming every spelling: the API matches names without regard
    # to case, so one query per spelling would count each row twice.
    page, pages = 0, 1
    while page < pages:
        got = ctx.http.post(
            EO_API,
            json={"entityNames": ctx.names, "pageIndex": page, "pageSize": 1000},
            headers={"Accept": "application/json"},
        ).json()
        if not isinstance(got, dict) or "results" not in got:
            raise SourceShapeError("Elections Ontario search returned no results array")
        pages = int(got.get("totalPages") or 0)
        for r in got["results"]:
            if not ctx.matches(r.get("entityName")):
                continue
            key = (
                str(r.get("entityId")),
                str(r.get("returnReferenceNumber")),
                str(r.get("returnTypeCode") or ""),
                str(r.get("returnTypeName") or ""),
                str(r.get("eventName") or "").strip(),
                str(r.get("eventYear") or ""),
                str(r.get("electoralDistrictName") or ""),
                str(r.get("entityTypeName") or ""),
                str(r.get("partyName") or ""),
                str(r.get("contributionSource") or ""),
            )
            g = groups[key]
            try:
                g["total"] += money(r.get("contributionAmount")) or Decimal(0)
            except ValueError:
                ctx.quarantine("bad_amount", "|".join(key))
                continue
            g["n"] += 1
        page += 1
    out: list[Draft] = []
    for group, g in sorted(groups.items()):
        _eid, ref, code, rtype, event, year, district, etype, party, source = group
        out.append(
            Draft(
                record_type="contributions_summary",
                title=f"{rtype or code}: contributions received, {event}",
                source_url=EO_PAGE,
                locator=f"return:{ref}:{source}",
                extraction="json",
                fiscal_year=year or None,
                amount=g["total"],
                location=district or None,
                details={
                    "return_reference": ref,
                    "return_type": code,
                    "entity_type": etype,
                    "electoral_event": event,
                    "party": party,
                    "contribution_source": source,
                    "contribution_count": g["n"],
                    "note": "Total of itemised contributions on this return (over $100 are "
                    "itemised); contributors are not named here.",
                },
                office=None,
            )
        )
    return out


# ── Integrity Commissioner public disclosure statements ──

OICO = "https://pds.oico.on.ca/Pages/Public/PublicDisclosures.aspx"
_INPUT = re.compile(r"<input\b[^>]*>", re.I)
_ATTR = re.compile(r'(\w+)="([^"]*)"')
_OPTION = re.compile(r'<option[^>]*value="([^"]*)"[^>]*>([^<]*)</option>', re.I)
_FIELDS = {
    "income": "fldMppIncome",
    "assets": "fldMppAssets",
    "liabilities": "fldMppLiabilities",
    "gifts_and_benefits": "fldGiftsAndBenefits",
    "offices_and_directorships": "fldOffices",
}


def _hidden(body: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for tag in _INPUT.findall(body):
        attrs = dict(_ATTR.findall(tag))
        if attrs.get("type", "").lower() == "hidden" and "name" in attrs:
            out[attrs["name"]] = htmllib.unescape(attrs.get("value", ""))
    return out


def _select(body: str, name: str) -> list[tuple[str, str]]:
    m = re.search(rf'<select name="{re.escape(name)}".*?</select>', body, re.S)
    if not m:
        return []
    return [(htmllib.unescape(v), htmllib.unescape(t).strip()) for v, t in _OPTION.findall(m[0])]


def _span(body: str, ident: str) -> str:
    m = re.search(rf'<span id="BodyContent_{ident}">(.*?)</span>', body, re.S)
    if not m:
        return ""
    return "\n".join(strip_tags(x) for x in re.split(r"<br\s*/?>", m[1]) if strip_tags(x))


def oico_disclosures(ctx: AdapterContext) -> list[Draft]:
    """One public disclosure statement per year (income, assets,
    liabilities, gifts, offices), plus one record per gift listed. The
    spouse's section is not kept."""
    year_field, member_field = "ctl00$BodyContent$ddlYear", "ctl00$BodyContent$ddlMemberName"
    first = int(ctx.param("first_year", 2018))
    body = ctx.http.get(OICO).text()
    years = [(v, t) for v, t in _select(body, year_field) if re.match(r"\d{4}", v) and int(v[:4]) >= first]
    if not years:
        raise SourceShapeError("disclosure page lists no years")
    out: list[Draft] = []
    for value, _label in sorted(years):
        year = int(value[:4])
        form = _hidden(body) | {"__EVENTTARGET": year_field, "__EVENTARGUMENT": "", year_field: value}
        by_year = ctx.http.post(OICO, data=form).text()
        members = [(v, t) for v, t in _select(by_year, member_field) if ctx.matches(t)]
        for member_value, _name in members:
            out.extend(_oico_statement(ctx, by_year, year, value, member_value, len(members) > 1))
    return out


def _oico_statement(
    ctx: AdapterContext, by_year: str, year: int, year_value: str, member_value: str, several: bool
) -> list[Draft]:
    """One statement (and its gifts). A year can list the same name twice
    (a leader's statement and an MPP statement): each is kept only when
    its riding / role is one of `ridings`, so a namesake is never taken."""
    year_field, member_field = "ctl00$BodyContent$ddlYear", "ctl00$BodyContent$ddlMemberName"
    form = _hidden(by_year) | {
        "__EVENTTARGET": member_field,
        "__EVENTARGUMENT": "",
        year_field: year_value,
        member_field: member_value,
    }
    got = ctx.http.post(OICO, data=form)
    page = got.text()
    shown = _span(page, "fldMemberName")
    if not ctx.matches(shown):
        raise SourceShapeError(f"{year}: statement page names {shown!r}")
    riding = _span(page, "fldRiding")
    ridings = {str(r).casefold() for r in ctx.param("ridings", [])}
    if (several or ridings) and riding.casefold() not in ridings:
        ctx.quarantine("riding_not_listed_for_name", f"{year}: {riding}")
        return []
    try:
        as_of = parse_date(_span(page, "fldAsOf"))
    except ValueError:
        ctx.quarantine("bad_as_of_date", str(year))
        return []
    fields = {k: _span(page, v) for k, v in _FIELDS.items()}
    url = f"{OICO}#year={year}"
    out = [
        Draft(
            record_type="disclosure_statement",
            title=f"Public disclosure statement as of {as_of} ({riding})",
            source_url=url,
            locator=f"{year}:{as_of}:statement",
            extraction="html",
            event_date=as_of,
            details={"year": year, "riding_or_role": riding, **fields},
            sha256=got.sha256,
            office="member",
        )
    ]
    for line in fields["gifts_and_benefits"].splitlines():
        gift = line.lstrip("•·- ").strip()
        if not line.lstrip().startswith(("•", "·", "-")) or not gift:
            continue
        out.append(
            Draft(
                record_type="gift",
                title=gift,
                source_url=url,
                locator=f"{year}:{as_of}:gift:{_h(gift)}",
                extraction="html",
                event_date=as_of,
                details={"year": year, "declared_in": "public disclosure statement"},
                sha256=got.sha256,
                office="member",
            )
        )
    return out
