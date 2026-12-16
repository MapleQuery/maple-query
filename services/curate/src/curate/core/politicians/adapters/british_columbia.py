"""British Columbia sources for the Premier (Lorne Doerkson since 2026-11-20).

- Open Information (docs.openinfo.gov.bc.ca): quarterly ministerial travel
  expense reports, found through the gov.bc.ca search page (its results are
  embedded JSON) and read from each record's HTML stub (meta tags).
- Legislative Assembly (LAMC): quarterly MLA compensation, travel and
  constituency-office summaries. Each quarter's PDF is fiscal-year-to-date,
  so every record is cumulative.
- BC Data Catalogue: ministry contract awards (BC Bid competitive awards).
- LIMS API: bills by sponsor (JSON per session).
- Elections BC FRPC: the full provincial contributions file (ASP.NET
  postback, ~83 MB), aggregated per filer / year / contributor class.
- Conflict of Interest Commissioner statements and gift notices, hosted by
  the Legislative Assembly (the commissioner's own site blocks scripts).

The leg.bc.ca document links open a viewer page; the same path under
`https://api.lims.leg.bc.ca/pdms/file/` serves the file itself.
"""

from __future__ import annotations

import calendar
import csv
import hashlib
import html as htmllib
import io
import re
import urllib.parse
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any

from curate.clients.http import FetchError
from curate.core.politicians.adapters._common import (
    fiscal_year_of,
    has_text_layer,
    parse_date,
    pdf_pages,
    strip_tags,
    xlsx_rows,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money, squash

LIMS = "https://api.lims.leg.bc.ca"
LIMS_FILE = f"{LIMS}/pdms/file/"
SPLIT = re.compile(r"\s{2,}")


def _is_missing(exc: FetchError) -> bool:
    return exc.status in (404, 410)


def _quarter_end(start: date) -> date:
    m = start.month + 2
    y = start.year + (m - 1) // 12
    m = (m - 1) % 12 + 1
    return date(y, m, calendar.monthrange(y, m)[1])


def _fy_start(fy: str) -> date:
    return date(int(fy[:4]), 4, 1)


def _fiscal_years(since_fy: str, today: date) -> list[str]:
    first = int(since_fy[:4])
    last = int(fiscal_year_of(today)[:4])
    return [f"{y}-{str(y + 1)[2:]}" for y in range(first, last + 1)]


# ── Open Information: ministerial travel expense reports ──

OPENINFO_SEARCH = "https://www2.gov.bc.ca/gov/search"
_STUB_URL = re.compile(r'"url","orderWeight":0,"value":"(https://docs\.openinfo\.gov\.bc\.ca/[^"]+?\.html)"')
_META = re.compile(r'<meta\s+name="([^"]+)"\s+content="([^"]*)"', re.I)


def parse_openinfo_stub(body: str) -> dict[str, str]:
    return {k.lower(): htmllib.unescape(v).strip() for k, v in _META.findall(body)}


def openinfo_travel(ctx: AdapterContext) -> list[Draft]:
    """Quarterly travel expense reports filed under the person's name.
    The search is narrowed with `inmeta:individual_name=<name>`; each hit's
    stub is re-checked against the exact name before it is kept."""
    search_id = str(ctx.param("search_id"))
    stubs: list[str] = []
    for name in ctx.names:
        for page in range(1, int(ctx.param("max_pages", 10)) + 1):
            got = ctx.http.get(
                OPENINFO_SEARCH,
                params={
                    "id": search_id,
                    "tab": 1,
                    "q": f"travel expense inmeta:individual_name={name}",
                    "page": page,
                },
            )
            body = got.text()
            if '"search_results"' not in body and "search_page" not in body:
                raise SourceShapeError("gov.bc.ca search page has no embedded search results")
            found = [u for u in dict.fromkeys(_STUB_URL.findall(body)) if u not in stubs]
            if not found:
                break
            stubs.extend(found)
    out: list[Draft] = []
    for url in stubs:
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        meta = parse_openinfo_stub(got.text())
        if not ctx.matches(meta.get("individual_name")):
            continue
        uid = meta.get("recorduid") or url.rsplit("/", 1)[-1].split("_", 1)[0]
        try:
            published = parse_date(meta.get("dc.published_date"))
            start = date(int(meta["year"]), int(meta["month"]), 1)
        except (KeyError, ValueError):
            ctx.quarantine("bad_period_or_date", uid)
            continue
        files = [f.strip() for f in meta.get("files", "").split(",") if f.strip()]
        pdf = urllib.parse.urljoin(url, urllib.parse.quote(files[0])) if files else url
        position = meta.get("position_title", "")
        out.append(
            Draft(
                record_type="travel_expense_report",
                title=meta.get("dc.title") or "Travel expense report",
                source_url=pdf,
                locator=uid,
                extraction="html",
                event_date=published,
                period_start=start,
                period_end=_quarter_end(start),
                fiscal_year=fiscal_year_of(start),
                details={
                    "description": meta.get("dc.description"),
                    "position": position,
                    "office": meta.get("dc.contributor"),
                    "record_page": url,
                    "note": "Totals and receipts are in the linked PDF; amounts are not extracted.",
                },
                sha256=got.sha256,
                office="premier" if position.casefold() == "premier" else None,
            )
        )
    return sorted(out, key=lambda d: d.locator)


# ── Legislative Assembly: quarterly MLA summaries (fiscal year to date) ──

LAMC_REPORTS: dict[str, tuple[str, str, list[str]]] = {
    "compensation": (
        "Combined-MLA-Compensation-Disclosures",
        "MLA compensation",
        ["basic_mla_compensation", "additional_salary", "executive_salary", "total"],
    ),
    "travel": (
        "Combined-MLA-Travel-Disclosures",
        "MLA travel expenses",
        [
            "capital_city_allowance_option",
            "capital_city_accommodation",
            "capital_city_per_diem",
            "members_travel_expense_allowance",
            "in_province_travel_costs",
            "in_province_per_diem",
            "accompanying_person_trips",
            "accompanying_person_travel_costs",
            "out_of_province_travel",
            "out_of_province_or_country_ministerial",
            "total",
        ],
    ),
    "constituency_office": (
        "Combined-MLA-Constituency-Office-Expenses",
        "Constituency office expenses",
        [
            "constituency",
            "size_km2",
            "registered_voters",
            "office_administration",
            "special_events_and_protocol",
            "communications_and_advertising",
            "office_supplies",
            "travel",
            "other_office_expenses",
            "total",
        ],
    ),
}


def lamc_url(fy: str, quarter: int, stem: str) -> str:
    return (
        f"{LIMS_FILE}content-committees/AccountabilityDocuments/MLAs/{fy}/Q{quarter}/Summary-Rpts/"
        f"{stem}-Q{quarter}-FY{fy}.pdf"
    )


def parse_lamc(
    ctx: AdapterContext, pages: list[str], *, kind: str, fy: str, quarter: int, url: str, sha: str
) -> Draft | None:
    _stem, label, columns = LAMC_REPORTS[kind]
    text = "\n".join(pages)
    if "Paid in the period" not in text:
        raise SourceShapeError(f"{url}: no 'Paid in the period' line")
    # The period is fixed by the file's place (fiscal year start to quarter
    # end); the printed dates sometimes carry typos ("Setember").
    start = _fy_start(fy)
    end = _quarter_end(
        date(start.year, 4 + 3 * (quarter - 1), 1) if quarter < 4 else date(start.year + 1, 1, 1)
    )
    for line in text.splitlines():
        cells = SPLIT.split(line.strip())
        if len(cells) < 3 or not ctx.matches(cells[0]):
            continue
        values = cells[1:]
        try:
            total = money(values[-1])
        except ValueError:
            ctx.quarantine("bad_total", f"{fy}Q{quarter}:{kind}")
            return None
        if len(values) == len(columns):
            breakdown: dict[str, Any] = {
                c: v.replace("$", "").strip() for c, v in zip(columns, values, strict=True)
            }
        else:
            breakdown = {"columns_as_printed": values}
        return Draft(
            record_type=f"mla_{kind}",
            title=f"{label}, fiscal year to date ({fy} Q{quarter})",
            source_url=url,
            locator=f"{fy}Q{quarter}:{kind}",
            extraction="pdf_text",
            period_start=start,
            period_end=end,
            fiscal_year=fy,
            amount=total,
            is_cumulative=True,
            details={
                **breakdown,
                "note": "Year-to-date total paid in the period; later quarters include earlier ones.",
            },
            sha256=sha,
            office="member",
        )
    return None


def lamc_quarterly(ctx: AdapterContext) -> list[Draft]:
    """One cumulative record per (fiscal year, quarter, report) naming the
    member. Quarters not yet posted answer 404 and are skipped."""
    kinds = list(ctx.param("reports", list(LAMC_REPORTS)))
    out: list[Draft] = []
    for fy in _fiscal_years(str(ctx.param("since_fy")), ctx.today):
        for quarter in (1, 2, 3, 4):
            for kind in kinds:
                url = lamc_url(fy, quarter, LAMC_REPORTS[kind][0])
                try:
                    got = ctx.http.get(url, archive_as=ctx.archive_key())
                except FetchError as exc:
                    if _is_missing(exc):
                        continue
                    raise
                if not got.body.startswith(b"%PDF"):
                    continue  # the API answers some missing files with a JSON error body
                pages = pdf_pages(got.body)
                if not has_text_layer(pages):
                    ctx.quarantine("scanned_pdf_no_text_layer", url)
                    continue
                draft = parse_lamc(ctx, pages, kind=kind, fy=fy, quarter=quarter, url=url, sha=got.sha256)
                if draft is None:
                    ctx.quarantine("member_not_in_report", f"{fy}Q{quarter}:{kind}")
                    continue
                out.append(draft)
    return out


# ── BC Data Catalogue: ministry contract awards ──

CKAN = "https://catalogue.data.gov.bc.ca/api/3/action/package_show"


def _resource_rows(body: bytes) -> list[dict[str, Any]]:
    if body.startswith(b"PK"):
        return xlsx_rows(body, header_contains="Award Total")
    text = body.decode("utf-8-sig", errors="replace")
    return [
        {(k or "").strip(): (v or "").strip() for k, v in r.items()}
        for r in csv.DictReader(io.StringIO(text))
    ]


def contract_awards(ctx: AdapterContext) -> list[Draft]:
    """Awards issued by or for the named organisations (e.g. Office of the
    Premier) on or after `since`. Only resources published after `since`
    can hold such awards, so older quarterly files are not fetched."""
    since = parse_date(ctx.param("since"))
    assert since is not None
    orgs = {squash(o) for o in ctx.param("organizations", [])}
    pkg = ctx.http.get(CKAN, params={"id": ctx.param("package")}).json()
    if not pkg.get("success"):
        raise SourceShapeError(f"CKAN package_show failed: {pkg.get('error')}")
    out: list[Draft] = []
    for res in pkg["result"]["resources"]:
        stamp = str(res.get("last_modified") or res.get("created") or "")[:10]
        try:
            published = parse_date(stamp)
        except ValueError:
            published = None
        if published is None or published < since:
            continue
        got = ctx.http.get(str(res["url"]), archive_as=ctx.archive_key())
        for row in _resource_rows(got.body):
            by = squash(str(row.get("Issued by Organization") or ""))
            for_ = squash(str(row.get("Issued for Organization") or ""))
            if by not in orgs and for_ not in orgs:
                continue
            opp = str(row.get("Opportunity ID") or "").strip()
            try:
                awarded = parse_date(row.get("Date Awarded"))
                amount = money(row.get("Award Total"))
            except ValueError:
                ctx.quarantine("bad_date_or_amount", opp)
                continue
            if awarded is None or awarded < since:
                continue
            vendor = str(row.get("Successful Vendor") or "").strip()
            out.append(
                Draft(
                    record_type="contract",
                    title=str(row.get("Title") or "Contract award"),
                    source_url=str(res["url"]),
                    locator=f"{opp}|{vendor}"
                    if opp
                    else hashlib.sha256(repr(sorted(row.items())).encode()).hexdigest()[:24],
                    extraction="xlsx" if got.body.startswith(b"PK") else "csv",
                    event_date=awarded,
                    amount=amount,
                    counterparty=vendor or None,
                    details={
                        "issued_by": row.get("Issued by Organization"),
                        "issued_for": row.get("Issued for Organization"),
                        "procurement_method": row.get("Procurement Method"),
                        "opportunity_id": opp,
                        "note": "Department contract, not personal spending.",
                    },
                    sha256=got.sha256,
                    office=None,
                )
            )
    return sorted(out, key=lambda d: d.locator)


# ── LIMS: bills sponsored ──


def _ordinal(n: int) -> str:
    suffix = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def lims_sessions(ctx: AdapterContext, since: date) -> list[tuple[int, str]]:
    got = ctx.http.get(f"{LIMS}/lims/parliaments").json()
    try:
        parls = got["allParliaments"]["nodes"]
    except (KeyError, TypeError) as exc:
        raise SourceShapeError("LIMS parliaments: unexpected JSON") from exc
    out: list[tuple[int, str]] = []
    for p in parls:
        for s in p.get("sessionsByParliamentId", {}).get("nodes", []):
            end = parse_date(s.get("endDate"))
            if end is not None and end < since:
                continue
            out.append(
                (
                    int(s["id"]),
                    f"{_ordinal(int(p['number']))} Parliament, {_ordinal(int(s['number']))} Session",
                )
            )
    return sorted(out)


def lims_bills(ctx: AdapterContext) -> list[Draft]:
    since = parse_date(ctx.param("since"))
    assert since is not None
    out: list[Draft] = []
    for sid, label in lims_sessions(ctx, since):
        url = f"{LIMS}/pdms/bills/progress-of-bills/{sid}"
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        bills = got.json()
        if not isinstance(bills, list):
            raise SourceShapeError(f"{url}: expected a list of bills")
        for b in bills:
            if not ctx.matches(b.get("memberAlias")):
                continue
            files = (b.get("files") or {}).get("nodes") or []
            first = next((f for f in files if f.get("path")), None)
            try:
                intro = parse_date(b.get("firstReading"))
            except ValueError:
                ctx.quarantine("bad_date", f"{sid}:{b.get('billId')}")
                continue
            stages = {
                k: b.get(k)
                for k in (
                    "firstReading",
                    "secondReading",
                    "committeeReading",
                    "reportReading",
                    "thirdReading",
                    "royalAssent",
                )
            }
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {b.get('billNumber')}: {b.get('title')}",
                    source_url=f"{LIMS_FILE}{str(first['path']).lstrip('/')}" if first else url,
                    locator=f"{sid}:{b.get('billId')}",
                    extraction="json",
                    event_date=intro,
                    counterparty=label,
                    details={
                        "session": label,
                        "bill_type": "government" if b.get("billTypeId") == 1 else "member",
                        "chapter": b.get("chapterNumber"),
                        **stages,
                    },
                    sha256=got.sha256,
                )
            )
    return out


# ── Elections BC: contributions file (aggregated) ──

FRPC_SA1 = "https://contributions.electionsbc.gov.bc.ca/pcs/SA1Full.aspx"
_HIDDEN = re.compile(r'<input type="hidden" name="(__[A-Z]+)" id="[^"]*" value="([^"]*)"')
CONTRIBUTOR_CLASS = {
    "1": "individuals",
    "2": "corporations",
    "3": "unincorporated businesses",
    "4": "trade unions",
    "5": "non-profit organizations",
    "6": "other contributors",
    "anon": "anonymous contributors",
}


def frpc_rows(text: io.TextIOBase) -> csv.DictReader[str]:
    """Skip the file's preamble (title, download date, asterisks) and read
    the tab-delimited table from its header row."""
    while True:
        line = text.readline()
        if not line:
            raise SourceShapeError("Elections BC file has no CONTRIBUTOR_NAME header")
        if line.startswith("CONTRIBUTOR_NAME\t"):
            return csv.DictReader(text, fieldnames=line.rstrip("\r\n").split("\t"), delimiter="\t")


def aggregate_frpc(ctx: AdapterContext, rows: Any) -> dict[tuple[str, ...], dict[str, Any]]:
    groups: dict[tuple[str, ...], dict[str, Any]] = defaultdict(
        lambda: {"n": 0, "total": Decimal(0), "first": None, "last": None}
    )
    for row in rows:
        if not ctx.matches(row.get("FILER_NAME")):
            continue
        try:
            when = parse_date(row.get("DATE"))
            amount = money(row.get("AMOUNT")) or Decimal(0)
        except ValueError:
            ctx.quarantine("bad_amount_or_date", f"{row.get('FILER_TYPE')}|{row.get('DATE')}")
            continue
        key = (
            (row.get("FILER_TYPE") or "").strip(),
            (row.get("AFFILIATION") or "").strip(),
            (row.get("ELECTORAL_DISTRICT") or "").strip(),
            str(when.year) if when else "",
            (row.get("CLASS") or "").strip(),
        )
        g = groups[key]
        g["n"] += 1
        g["total"] += amount
        if when:
            g["first"] = min(g["first"] or when, when)
            g["last"] = max(g["last"] or when, when)
    return groups


def frpc_drafts(groups: dict[tuple[str, ...], dict[str, Any]], *, sha: str | None) -> list[Draft]:
    out: list[Draft] = []
    for key, g in sorted(groups.items()):
        filer_type, affiliation, district, year, klass = key
        who = CONTRIBUTOR_CLASS.get(klass.casefold(), f"contributor class {klass or 'unknown'}")
        out.append(
            Draft(
                record_type="contributions_summary",
                title=f"{filer_type.title() or 'Filer'} contributions from {who}, {year or 'undated'}"
                + (f" ({affiliation.title()})" if affiliation else ""),
                source_url=FRPC_SA1,
                locator=hashlib.sha256("|".join(key).encode()).hexdigest()[:24],
                extraction="txt",
                period_start=g["first"],
                period_end=g["last"],
                amount=g["total"],
                counterparty=who,
                location=district.title() or None,
                details={
                    "filer_type": filer_type,
                    "affiliation": affiliation,
                    "contributor_class": klass,
                    "contribution_count": g["n"],
                    "note": (
                        "Totals of contributions listed in Elections BC's file (contributors giving more "
                        "than $250); smaller contributions appear only in the filed reports. Donors are "
                        "not named here."
                    ),
                },
                sha256=sha,
                office=None,
            )
        )
    return out


def electionsbc_contributions(ctx: AdapterContext) -> list[Draft]:
    page = ctx.http.get(FRPC_SA1).text()
    form = dict(_HIDDEN.findall(page))
    if "__VIEWSTATE" not in form:
        raise SourceShapeError("SA1Full.aspx has no __VIEWSTATE")
    form["ctl00$ContentPlaceHolder1$cmdFull"] = "Download"
    dl = ctx.http.download(FRPC_SA1, data=form, archive_as=ctx.archive_key())
    try:
        with dl.path.open("r", encoding="cp1252", errors="replace", newline="") as fh:
            groups = aggregate_frpc(ctx, frpc_rows(fh))
    finally:
        dl.path.unlink(missing_ok=True)
    return frpc_drafts(groups, sha=dl.sha256)


# ── Conflict of Interest Commissioner: statements and gift notices ──

_PARA = re.compile(r"<p>(.*?)</p>\s*(<ul>.*?</ul>)?", re.S | re.I)
_LINK = re.compile(r'href="([^"]+\.pdf)"', re.I)
_LI = re.compile(r"<li>(.*?)</li>", re.S | re.I)
_AS_AT = re.compile(r"As at\s+([A-Z][a-z]+)\s+(\d{1,2})\s*,\s*(\d{4})")
_FILED = re.compile(r"this\s+(\d{1,2})\s*(?:st|nd|rd|th)?\s+day of\s+([A-Z][a-z]+),?\s+(\d{4})")
_LABEL_DATE = re.compile(r"([A-Z][a-z]+ \d{1,2}, \d{4})")


def lims_pdf_url(href: str) -> str:
    path = href.split("/parliamentary-documents/", 1)[-1] if "/parliamentary-documents/" in href else href
    return LIMS_FILE + path.lstrip("/")


def coi_links(ctx: AdapterContext, page: str) -> list[tuple[str, str]]:
    """(label, href) for every document listed under the member's entry."""
    out: list[tuple[str, str]] = []
    for para, ul in _PARA.findall(page):
        text = strip_tags(para)
        name = text.split(" - ", 1)[0].strip()
        if not ctx.matches(name):
            continue
        for chunk in re.split(r"\]", para):
            href = _LINK.search(chunk)
            if href:
                year = re.findall(r"(\d{4})\s*\[", strip_tags(chunk) + "[")
                out.append((f"Public disclosure statement {year[-1] if year else ''}".strip(), href.group(1)))
        for li in _LI.findall(ul or ""):
            href = _LINK.search(li)
            if href:
                out.append((strip_tags(li).split("[", 1)[0].strip(), href.group(1)))
    return out


def coi_statements(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("index_url"))
    page = ctx.http.get(index).text()
    if "Public Disclosure Statement" not in page:
        raise SourceShapeError("disclosure index has no 'Public Disclosure Statement' entries")
    out: list[Draft] = []
    for label, href in coi_links(ctx, page):
        url = lims_pdf_url(htmllib.unescape(href))
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body) if got.body.startswith(b"%PDF") else []
        text = " ".join(" ".join(p.split()) for p in pages)
        as_at = filed = None
        m = _AS_AT.search(text)
        if m:
            as_at = parse_date(f"{m[1]} {m[2]}, {m[3]}")
        m = _FILED.search(text)
        if m:
            filed = parse_date(f"{m[2]} {m[1]}, {m[3]}")
        try:
            label_date = parse_date(_LABEL_DATE.search(label).group(1)) if _LABEL_DATE.search(label) else None  # type: ignore[union-attr]
        except ValueError:
            label_date = None
        low = label.casefold()
        kind = "gift" if "gift" in low else "material_change" if "material" in low else "disclosure_statement"
        out.append(
            Draft(
                record_type=kind,
                title=label,
                source_url=url,
                locator=urllib.parse.unquote(url.rsplit("/MLAs/", 1)[-1]),
                extraction="pdf_text",
                event_date=label_date or as_at or filed,
                details={
                    "as_at": as_at,
                    "filed": filed,
                    "text": text[:4000] if has_text_layer(pages) else None,
                    "note": None if has_text_layer(pages) else "Scanned document; text not extracted.",
                },
                sha256=got.sha256,
            )
        )
    return out
