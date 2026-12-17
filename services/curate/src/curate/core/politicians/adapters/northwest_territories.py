"""Northwest Territories sources for Premier R.J. Simpson.

- Executive and Indigenous Affairs: ministerial travel expenses (CSV,
  one row per trip, every minister since 2017).
- Finance: GNWT contract reports on opendata.gov.nt.ca (CKAN, one XLSX
  per fiscal year-to-date), filtered to Executive and Indigenous Affairs.
- Legislative Assembly: tabled documents (HTML table, member column).
- Elections NWT: 2023 candidate financial report summaries (XLSX),
  aggregated per contributor type; contributors are never kept.
- Integrity Commissioner: public disclosure statements (PDF) listed on
  the Legislative Library's LibGuide.

Name warning: GNWT finance data calls him "Simpson, Rocky J". His father
Rocky Simpson (Hay River South, 2019-23) is a different person, so every
adapter here pairs the exact name with a second condition (department,
district or member page) and never matches on the surname alone.
"""

from __future__ import annotations

import hashlib
import html as htmllib
import re
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any
from urllib.parse import urljoin

from curate.clients.http import BROWSER_UA
from curate.core.politicians.adapters._common import (
    csv_rows,
    fiscal_year_of,
    has_text_layer,
    parse_date,
    pdf_pages,
    strip_tags,
    xlsx_rows,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money

TRAVEL_CSV = "https://engage.eia.gov.nt.ca/en/ministerial-travel/ministerial-travel-expenses/?format=csv"
CKAN = "https://opendata.gov.nt.ca/api/3/action/package_show"
ASSEMBLY = "https://www.ntlegislativeassembly.ca"
BROWSER = {"User-Agent": BROWSER_UA}

_WS = re.compile(r"\s+")


def _squash(text: Any) -> str:
    return _WS.sub(" ", str(text or "")).strip()


def _department_ok(ctx: AdapterContext, department: str) -> bool:
    """The trip's department list (comma-separated) names one of the
    departments the premier holds (param `departments`)."""
    wanted = {d.casefold() for d in ctx.param("departments", [])}
    have = {d.strip().casefold() for d in department.split(",")}
    # "Executive and Indigenous Affairs" contains no comma, so a plain split works.
    return bool(wanted & have)


# ── Ministerial travel (EIA CSV) ──


def _trip_dates(raw: str) -> tuple[date | None, date | None]:
    parts = [p.strip() for p in raw.split(" - ")]
    start = parse_date(parts[0])
    end = parse_date(parts[1]) if len(parts) > 1 else start
    return start, end


def ministerial_travel(ctx: AdapterContext) -> list[Draft]:
    """One record per trip filed under the premier's exact name in one of
    his departments, on or after `since`."""
    got = ctx.http.get(TRAVEL_CSV, headers=BROWSER, archive_as=ctx.archive_key())
    rows = list(csv_rows(got.text()))
    if not rows or not {"date", "department", "name", "amount"} <= set(rows[0]):
        raise SourceShapeError("ministerial travel CSV lacks date/department/name/amount columns")
    since = parse_date(ctx.param("since"))
    out: list[Draft] = []
    for r in rows:
        if not ctx.matches(r.get("name")) or not _department_ok(ctx, r.get("department", "")):
            continue
        key = f"{r.get('date')}|{r.get('description')}|{r.get('location')}|{r.get('amount')}"
        try:
            start, end = _trip_dates(r.get("date", ""))
            amount = money(r.get("amount"))
        except ValueError:
            ctx.quarantine("bad_date_or_amount", key)
            continue
        if start is None:
            ctx.quarantine("no_date", key)
            continue
        if since and start < since:
            continue
        out.append(
            Draft(
                record_type="travel",
                title=_squash(r.get("description")) or "Ministerial travel",
                source_url=TRAVEL_CSV,
                locator=key,
                extraction="csv",
                event_date=start,
                period_start=start,
                period_end=end,
                fiscal_year=fiscal_year_of(start),
                amount=amount,
                location=_squash(r.get("location")) or None,
                # `as_of` is when the portal generated the file, not a fact
                # about the trip: storing it would rewrite every row weekly.
                details={"department": r.get("department")},
                sha256=got.sha256,
                office="premier",
            )
        )
    out.sort(key=lambda d: (d.event_date or date.min, d.locator))
    return out


# ── Contracts (Finance, opendata CKAN) ──

_PERIOD = re.compile(r"Apr(?:il)?\s+1\s+(\d{4})\s+to\s+([A-Za-z]+)\.?\s+(\d{1,2})\s+(\d{4})", re.I)


def _latest_report_per_year(resources: list[dict[str, Any]]) -> dict[str, tuple[date, dict[str, Any]]]:
    """Each fiscal year's reports are cumulative (Q1, Q1-2, ...): keep the
    one with the latest period end per fiscal year."""
    best: dict[str, tuple[date, dict[str, Any]]] = {}
    for res in resources:
        m = _PERIOD.search(str(res.get("name") or ""))
        if not m or str(res.get("format", "")).upper() != "XLSX":
            continue
        end = parse_date(f"{m[2]} {m[3]} {m[4]}")
        assert end is not None
        fy = f"{m[1]}-{str(int(m[1]) + 1)[2:]}"
        if fy not in best or end > best[fy][0]:
            best[fy] = (end, res)
    return best


def _norm_header(row: dict[str, Any]) -> dict[str, Any]:
    return {_squash(k): v for k, v in row.items()}


def contracts(ctx: AdapterContext) -> list[Draft]:
    """Contracts reported by the premier's department since he took office
    (`since`): every row of later fiscal years, and rows of the fiscal year
    he took office that start on or after `since`. Department spending,
    never personal spending."""
    pkg = ctx.http.get(CKAN, params={"id": str(ctx.param("package"))}).json()
    if not pkg.get("success"):
        raise SourceShapeError(f"CKAN package_show failed: {pkg.get('error')}")
    reports = _latest_report_per_year(pkg["result"].get("resources", []))
    if not reports:
        raise SourceShapeError("contracts-report package lists no fiscal-year XLSX")
    since = parse_date(ctx.param("since"))
    assert since is not None
    since_fy = fiscal_year_of(since)
    department = str(ctx.param("department"))
    out: list[Draft] = []
    for fy, (end, res) in sorted(reports.items()):
        if fy < since_fy:
            continue
        url = str(res["url"])
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        rows = [_norm_header(r) for r in xlsx_rows(got.body, header_contains="Contracting Department")]
        if rows and "Contract ID Number" not in rows[0]:
            raise SourceShapeError(f"{url}: no 'Contract ID Number' column")
        for r in rows:
            if _squash(r.get("Contracting Department")) != department:
                continue
            cid = _squash(r.get("Contract ID Number"))
            loc = f"{fy}:{_squash(r.get('SetID'))}:{cid}"
            try:
                start = parse_date(r.get("Contract Original Start Date"))
                expiry = parse_date(r.get("Expiry Date"))
                value = money(r.get("Revised Amount (for fiscal reporting period)"))
                original = money(r.get("Contract Amount (for fiscal reporting period)"))
            except ValueError:
                ctx.quarantine("bad_date_or_amount", loc)
                continue
            if not cid:
                ctx.quarantine("no_contract_id", loc)
                continue
            if fy == since_fy and (start is None or start < since):
                continue
            out.append(
                Draft(
                    record_type="contract",
                    title=_squash(r.get("Contract Title")) or "Contract",
                    source_url=url,
                    locator=loc,
                    extraction="xlsx",
                    event_date=start,
                    fiscal_year=fy,
                    amount=value,
                    counterparty=_squash(r.get("Contractor Name")) or None,
                    location=_squash(r.get("Contract BIP Community")) or None,
                    details={
                        "buying_department": department,
                        "contract_id": cid,
                        "contract_type": _squash(r.get("Contract Type")),
                        "method": _squash(r.get("Contract Method")),
                        "request_format": _squash(r.get("Contract Request Format")),
                        "original_amount": str(original) if original is not None else None,
                        "start_date": start.isoformat() if start else None,
                        "expiry_date": expiry.isoformat() if expiry else None,
                        "report_period_end": end.isoformat(),
                        "note": "Department contract, not personal spending.",
                    },
                    sha256=got.sha256,
                    office="premier",
                )
            )
    return out


# ── Tabled documents (Legislative Assembly) ──

_TD_ROW = re.compile(r"<tr>(.*?)</tr>", re.S)
_TD_CELL = re.compile(r'<td headers="view-field-([a-z-]+)-table-column"[^>]*>(.*?)</td>', re.S)
_TD_FILE = re.compile(r'<a href="([^"]+)"[^>]*class="media-name"[^>]*>(.*?)</a>', re.S)
_TD_MEMBER = re.compile(r'<a href="(/meet-members/mla/[^"]+)"[^>]*>(.*?)</a>', re.S)
_TD_TIME = re.compile(r'<time datetime="(\d{4}-\d{2}-\d{2})')
_LAST_PAGE = re.compile(r"(?:[?&]|&amp;)page=(\d+)")


def tabled_documents(ctx: AdapterContext) -> list[Draft]:
    """Documents the premier tabled, from the Assembly's tabled-document
    list for each session in `sessions` (Drupal view ids). A row counts
    only when the member link is his page (`member_path`) and its text is
    one of his names: Rocky Simpson has a different page."""
    member_path = str(ctx.param("member_path"))
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        page = 0
        last = 0
        while page <= last:
            url = f"{ASSEMBLY}/documents-proceedings/tabled-documents"
            got = ctx.http.get(url, params={"assembly_session": session, "page": page}, headers=BROWSER)
            body = got.text()
            if page == 0:
                if "views-field-field-document-number" not in body:
                    if "No media found" in body:
                        break  # an empty session
                    raise SourceShapeError("tabled documents page has no document table")
                last = max((int(n) for n in _LAST_PAGE.findall(body)), default=0)
            for row in _TD_ROW.findall(body):
                cells = dict(_TD_CELL.findall(row))
                mem = _TD_MEMBER.search(cells.get("member", ""))
                if not mem or mem.group(1) != member_path or not ctx.matches(strip_tags(mem.group(2))):
                    continue
                number = strip_tags(cells.get("document-number", ""))
                assembly = strip_tags(cells.get("assembly-number", ""))
                sess = strip_tags(cells.get("session-number", ""))
                f = _TD_FILE.search(cells.get("media-file", ""))
                when = _TD_TIME.search(cells.get("date", ""))
                loc = f"TD {number}-{assembly}({sess})"
                if not f or not when or not number:
                    ctx.quarantine("unparseable_row", loc)
                    continue
                out.append(
                    Draft(
                        record_type="tabled_document",
                        title=strip_tags(f.group(2)),
                        source_url=urljoin(ASSEMBLY, htmllib.unescape(f.group(1))),
                        locator=loc,
                        extraction="html",
                        event_date=parse_date(when.group(1)),
                        details={"document_number": loc, "assembly": assembly, "session": sess},
                        office=None,
                    )
                )
            page += 1
    out.sort(key=lambda d: (d.event_date or date.min, d.locator))
    return out


# ── Elections NWT candidate financial reports ──


def election_contributions(ctx: AdapterContext) -> list[Draft]:
    """Totals per contributor type and monetary/non-monetary for the
    premier's candidate return. Rows match on the candidate code the
    workbook uses (e.g. 'RJSimpson') AND his district; contributor names
    are read only to be dropped."""
    url = str(ctx.param("url"))
    district = str(ctx.param("district"))
    dl = ctx.http.download(url, headers=BROWSER, archive_as=ctx.archive_key())
    try:
        rows = xlsx_rows(dl.path.read_bytes(), sheet=str(ctx.param("sheet", "Contributions")))
    finally:
        dl.path.unlink(missing_ok=True)
    if rows and not {"Candidate", "Electoral District", "Type"} <= set(rows[0]):
        raise SourceShapeError("contributions sheet lacks Candidate / Electoral District / Type")
    groups: dict[tuple[str, str], dict[str, Any]] = defaultdict(lambda: {"n": 0, "total": Decimal(0)})
    for i, r in enumerate(rows):
        if not ctx.matches(r.get("Candidate")) or _squash(r.get("Electoral District")) != district:
            continue
        try:
            normal = money(r.get("Normal")) or Decimal(0)
            own = money(r.get("Self-Contribution")) or Decimal(0)
        except ValueError:
            ctx.quarantine("bad_amount", f"row {i}")
            continue
        key = (_squash(r.get("Type")) or "Unspecified", _squash(r.get("Monetary")) or "Unspecified")
        groups[key]["n"] += 1
        groups[key]["total"] += normal + own
    election = parse_date(ctx.param("election_date"))
    label = str(ctx.param("election_label"))
    out: list[Draft] = []
    for (ctype, kind), g in sorted(groups.items()):
        out.append(
            Draft(
                record_type="contributions_summary",
                title=f"{label}: {kind.lower()} contributions from {ctype.lower()} contributors",
                source_url=url,
                locator=f"{label}|{district}|{ctype}|{kind}",
                extraction="xlsx",
                event_date=election,
                amount=g["total"],
                counterparty=ctype,
                location=district,
                details={
                    "contribution_count": g["n"],
                    "contributor_type": ctype,
                    "monetary_or_in_kind": kind,
                    "note": "Totals per contributor type; contributors are not named.",
                },
                sha256=dl.sha256,
                office="member",
            )
        )
    return out


# ── Integrity Commissioner public disclosure statements ──

_GUIDE_LINK = re.compile(r'<a[^>]+href="([^"]*ld\.php\?content_id=\d+)"[^>]*>(.*?)</a>', re.S)
_AS_AT = re.compile(r"as at\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4})", re.I)
_MEMBER_LINE = re.compile(r"MEMBER:\s+(.+)")
_INCOME = re.compile(r"B\.\s+Member.{0,3}Income\s+Description\s+Source\s+(.*?)\s+C\.\s+Member", re.S)


def _content_id(href: str) -> str:
    m = re.search(r"content_id=(\d+)", href)
    return f"content_id={m.group(1)}" if m else hashlib.sha256(href.encode()).hexdigest()[:24]


def disclosure_statements(ctx: AdapterContext) -> list[Draft]:
    """One record per annual public disclosure statement. The guide's link
    text must equal one of `names` (they include the district, so Rocky
    Simpson's 'Hay River South' links never match); the PDF must then name
    Simpson and Hay River North."""
    index = str(ctx.param("index_url"))
    page = ctx.http.get(index, headers=BROWSER).text()
    links = [
        (htmllib.unescape(href), strip_tags(text))
        for href, text in _GUIDE_LINK.findall(page)
        if ctx.matches(strip_tags(text))
    ]
    if not _GUIDE_LINK.search(page):
        raise SourceShapeError("disclosure guide lists no documents")
    out: list[Draft] = []
    for href, label in links:
        got = ctx.http.get(href, headers=BROWSER, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", href)
            continue
        text = "\n".join(pages)
        member = _MEMBER_LINE.search(text)
        as_at = _AS_AT.search(text)
        district = str(ctx.param("district"))
        if not member or "Simpson" not in member.group(1) or district not in text:
            ctx.quarantine("statement_does_not_name_member", href)
            continue
        try:
            when = parse_date(as_at.group(1)) if as_at else None
        except ValueError:
            when = None
        if when is None:
            ctx.quarantine("no_as_at_date", href)
            continue
        income = _INCOME.search(_WS.sub(" ", text))
        out.append(
            Draft(
                record_type="disclosure_statement",
                title=f"Member's public disclosure statement as at {when.isoformat()}",
                source_url=href,
                locator=_content_id(href),
                extraction="pdf_text",
                event_date=when,
                details={
                    "member": _squash(member.group(1)),
                    "guide_label": label,
                    "member_income_sources": _squash(income.group(1)) if income else None,
                    "publisher_note": "Prepared by the Integrity Commissioner; values are not disclosed.",
                },
                sha256=got.sha256,
                office=None,
            )
        )
    out.sort(key=lambda d: (d.event_date or date.min, d.locator))
    return out
