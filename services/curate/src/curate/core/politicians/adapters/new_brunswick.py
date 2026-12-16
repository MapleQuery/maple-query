"""New Brunswick sources for the Premier (Susan Holt).

- Senior Executive Expenses (Finance and Treasury Board) on GNB's
  Socrata: one dataset per quarter, found through the Socrata catalog
  and read with SODA (the legacy rows.csv export answers 410).
- Legislative Assembly members' expense reports: annual constituency
  office totals and annual members' expenses (text PDFs).
- Legislative Assembly bills: each bill page names its sponsor.
"""

from __future__ import annotations

import hashlib
import re
from datetime import date
from io import BytesIO
from typing import Any

from pypdf import PdfReader

from curate.core.politicians.adapters._common import has_text_layer, parse_date, strip_tags
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money, squash

SOCRATA_CATALOG = "https://gnb.socrata.com/api/catalog/v1"
GNB_SOCRATA = "https://gnb.socrata.com"
_SEE = re.compile(r"^Senior Executive Expenses (\d{4})-(?:\d{2}|\d{4}) Q([1-4]) /")


def _h(*parts: Any, n: int = 12) -> str:
    return hashlib.sha256("\x1f".join(str(p) for p in parts).encode()).hexdigest()[:n]


def _col(row: dict[str, Any], prefix: str) -> str:
    """Column names drift between quarters (date_mm_dd_yy_… vs
    date_yy_mm_dd_…): take the one starting with `prefix`."""
    for k, v in row.items():
        if k.startswith(prefix):
            return str(v or "").strip()
    return ""


def _quarter_datasets(ctx: AdapterContext) -> list[tuple[int, int, str, str]]:
    """(fiscal start year, quarter, dataset id, name) since `since_year`."""
    got = ctx.http.get(
        SOCRATA_CATALOG,
        params={"q": "Senior Executive Expenses", "limit": 200},
    ).json()
    results = got.get("results") if isinstance(got, dict) else None
    if not isinstance(results, list):
        raise SourceShapeError("Socrata catalog returned no results list")
    since = int(ctx.param("since_year", 2024))
    out = []
    for r in results:
        res = r.get("resource") or {}
        m = _SEE.match(str(res.get("name") or ""))
        if not m or int(m[1]) < since:
            continue
        out.append((int(m[1]), int(m[2]), str(res["id"]), str(res["name"])))
    if not out:
        raise SourceShapeError("no Senior Executive Expenses quarter found in the catalog")
    return sorted(set(out))


def senior_executive_expenses(ctx: AdapterContext) -> list[Draft]:
    """Every expense line filed under the person's exact name, all
    quarters since `since_year` (one SODA dataset per quarter)."""
    out: list[Draft] = []
    for fy, q, ident, _name in _quarter_datasets(ctx):
        url = f"{GNB_SOCRATA}/resource/{ident}.json"
        got = ctx.http.get(url, params={"$limit": 50000}, archive_as=ctx.archive_key())
        rows = got.json()
        if not isinstance(rows, list):
            raise SourceShapeError(f"{url}: not a list")
        fy_label = f"{fy}-{str(fy + 1)[2:]}"
        for r in rows:
            if not ctx.matches(_col(r, "name")):
                continue
            number, kind, when_raw = _col(r, "number"), _col(r, "type"), _col(r, "date")
            justification = _col(r, "justification")
            loc = f"{ident}:{number}:" + _h(kind, when_raw, _col(r, "amount"), justification)
            try:
                when = parse_date(when_raw[:10]) if when_raw else None
                amount = money(_col(r, "amount"))
            except ValueError:
                ctx.quarantine("bad_date_or_amount", loc)
                continue
            position = _col(r, "position")
            out.append(
                Draft(
                    record_type="expense",
                    title=justification or kind or "Senior executive expense",
                    source_url=f"{GNB_SOCRATA}/d/{ident}",
                    locator=loc,
                    extraction="json",
                    event_date=when,
                    fiscal_year=fy_label,
                    amount=amount,
                    details={
                        "expense_type": kind,
                        "claim_number": number,
                        "purpose": _col(r, "purpose"),
                        "department": _col(r, "department"),
                        "position": position,
                        "quarter": f"{fy_label} Q{q}",
                    },
                    sha256=got.sha256,
                    office="premier" if "premier" in position.lower() else None,
                )
            )
    return out


# ── Legislative Assembly members' expense reports (PDF) ──

LEGNB = "https://www.legnb.ca"
_PDF_LINK = re.compile(r'href="(/content/members[\\/]expenses[\\/][^"]+?\.pdf)"', re.I)
_ANNUAL = re.compile(r"[\\/](\d{4})-(\d{2})_?(ConstituencyCirconscription|MembersExpensesFraisDeputes)\.pdf$")
_MONEY = r"(?:\d{1,3}(?:,\d{3})*|-)"
_MEMBER_COLUMNS = (
    "sessional_allowance",
    "kilometric_allowance",
    "air_fare",
    "committee_allowance",
    "committee_indemnity",
    "conference_and_other",
    "travel_trip_allowance",
    "career_counselling_training",
    "total",
)


def _annual_reports(ctx: AdapterContext, kind: str) -> list[tuple[int, str]]:
    body = ctx.http.get(f"{LEGNB}/en/members/expenses").text()
    since = int(ctx.param("since_year", 2023))
    out = []
    for path in set(_PDF_LINK.findall(body)):
        m = _ANNUAL.search(path)
        if not m or m[3] != kind or int(m[1]) < since:
            continue
        out.append((int(m[1]), LEGNB + path.replace("\\", "%5C")))
    if not out:
        raise SourceShapeError(f"expenses page links no annual {kind} report since {since}")
    return sorted(out)


def _pdf_text(ctx: AdapterContext, url: str) -> tuple[list[str], str]:
    got = ctx.http.get(url, archive_as=ctx.archive_key())
    # These reports are rotated landscape pages: layout mode loses them,
    # plain extraction keeps each table row on one line.
    lines = []
    for page in PdfReader(BytesIO(got.body)).pages:
        lines.extend((page.extract_text() or "").splitlines())
    if not has_text_layer(["\n".join(lines)]):
        raise SourceShapeError(f"{url}: no text layer (scanned)")
    return lines, got.sha256


def legnb_constituency(ctx: AdapterContext) -> list[Draft]:
    """Annual constituency office expenses (one total per member)."""
    out: list[Draft] = []
    pattern = re.compile(r"([A-ZÀ-Ý][^\d$]*?,[^\d$]+?)\s+(\d{1,3}(?:,\d{3})*)\b")
    for year, url in _annual_reports(ctx, "ConstituencyCirconscription"):
        lines, sha = _pdf_text(ctx, url)
        hits = [
            (name.strip(), amt) for line in lines for name, amt in pattern.findall(line) if ctx.matches(name)
        ]
        if len(hits) > 1:
            ctx.quarantine("name_listed_twice", url)
            continue
        fy = f"{year}-{str(year + 1)[2:]}"
        for name, amt in hits:
            out.append(
                Draft(
                    record_type="constituency_office_total",
                    title=f"Constituency office expenses, {fy}",
                    source_url=url,
                    locator=f"{fy}:constituency",
                    extraction="pdf_text",
                    period_start=date(year, 4, 1),
                    period_end=date(year + 1, 3, 31),
                    fiscal_year=fy,
                    amount=money(amt),
                    details={"listed_as": name},
                    sha256=sha,
                    office="member",
                )
            )
    return out


def legnb_member_expenses(ctx: AdapterContext) -> list[Draft]:
    """Annual members' expenses (sessional, mileage, airfare, committee,
    conference, travel, training): one record per column, the row total
    marked cumulative. Ministers paid through their department are not
    listed in every year."""
    out: list[Draft] = []
    row = re.compile(r"^(.+?)\s+((?:" + _MONEY + r"\s+){8}" + _MONEY + r")\s*$")
    for year, url in _annual_reports(ctx, "MembersExpensesFraisDeputes"):
        lines, sha = _pdf_text(ctx, url)
        fy = f"{year}-{str(year + 1)[2:]}"
        for line in lines:
            m = row.match(line.strip())
            if not m:
                if any(squash(n) in squash(line) for n in ctx.names):
                    ctx.quarantine("row_not_nine_columns", f"{url}: {line.strip()[:80]}")
                continue
            if not ctx.matches(m[1]):
                continue
            values = m[2].split()
            for col, raw in zip(_MEMBER_COLUMNS, values, strict=True):
                try:
                    amount = money("0" if raw == "-" else raw)
                except ValueError:
                    ctx.quarantine("bad_amount", f"{fy}:{col}")
                    continue
                label = col.replace("_", " ")
                out.append(
                    Draft(
                        record_type=f"member_{col}",
                        title=f"Members' expenses: {label}, {fy}",
                        source_url=url,
                        locator=f"{fy}:{col}",
                        extraction="pdf_text",
                        period_start=date(year, 4, 1),
                        period_end=date(year + 1, 3, 31),
                        fiscal_year=fy,
                        amount=amount,
                        is_cumulative=col == "total",
                        details={"listed_as": m[1].strip()},
                        sha256=sha,
                        office="member",
                    )
                )
    return out


# ── Bills (legnb.ca) ──

_BILL_ITEM = re.compile(
    r'<a href="(/en/legislation/bills/(\d+)/(\d+)/(\d+)/[^"]+)">\s*(.*?)\s*</a>.*?Introduced:\s*([\d/]+)',
    re.S,
)


def _mdy(text: str) -> date:
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", text.strip())
    if not m:
        raise ValueError(f"not M/D/YYYY: {text!r}")
    return date(int(m[3]), int(m[1]), int(m[2]))


def legnb_bills(ctx: AdapterContext) -> list[Draft]:
    """Bills whose page says 'Sponsored by' the person, for each
    legislature/session in `sessions` (e.g. "61/3")."""
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        listing = ctx.http.get(f"{LEGNB}/en/legislation/bills/{session}").text()
        items = _BILL_ITEM.findall(listing)
        if not items and "bill-item" in listing:
            raise SourceShapeError(f"bills {session}: list shape changed")
        for path, leg, sess, num, title, introduced in items:
            url = LEGNB + path
            got = ctx.http.get(url)
            page = got.text()
            m = re.search(r"Sponsored by</span>.*?<h3>(.*?)</h3>", page, re.S)
            if not m:
                ctx.quarantine("no_sponsor_on_bill_page", url)
                continue
            if not ctx.matches(strip_tags(m[1])):
                continue
            kind = re.search(r"Bill Type</span>\s*(.*?)\s*</div>", page, re.S)
            status = re.search(r"Status</span>\s*(.*?)\s*</div>", page, re.S)
            try:
                when = _mdy(introduced)
            except ValueError:
                ctx.quarantine("bad_date", url)
                continue
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {num}: {strip_tags(title)}",
                    source_url=url,
                    locator=f"{leg}-{sess}:{num}",
                    extraction="html",
                    event_date=when,
                    details={
                        "bill_type": strip_tags(kind[1]) if kind else None,
                        "status": strip_tags(status[1]) if status else None,
                        "legislature": leg,
                        "session": sess,
                    },
                    sha256=got.sha256,
                    office=None,
                )
            )
    return out
