"""Manitoba sources for the Premier (Wab Kinew, premier since 2023-10-18).

- Office of the Premier: out-of-province trips (HTML summary per quarter
  plus a detail page per trip) and the annual minister's-expenses PDF.
  The trip pages name no person, only "the Premier": a trip is his when
  its start date falls in his term (`since`).
- Legislative Assembly: annual Report of Amounts Paid or Payable to
  Members (PDF; compensation and expense allowances per member).
- Disclosure of Contracts API (JSON), business area 2200 = Executive Council.
- Legislative Assembly bills index per session (sponsor per bill).
- Elections Manitoba: the candidate's audited financial statement (F922).
- Ethics Commissioner: filings list (form POST) plus each gift / private
  air travel disclosure (text PDFs).
"""

from __future__ import annotations

import html as htmllib
import re
import urllib.parse
from datetime import date
from decimal import Decimal
from typing import Any

from curate.clients.http import FetchError
from curate.core.politicians.adapters._common import (
    MONTHS,
    fiscal_year_of,
    has_text_layer,
    parse_date,
    pdf_pages,
    strip_tags,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money


def _pages(body: bytes) -> list[str]:
    """Page texts of a PDF body; a non-PDF answer (an HTML error page
    served with 200) is a shape error, never 'no records'."""
    if not body.lstrip()[:5].startswith(b"%PDF"):
        raise SourceShapeError("expected a PDF, got " + repr(body[:40]))
    return pdf_pages(body)


_TR = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S | re.I)
_TD = re.compile(r"<td[^>]*>(.*?)</td>", re.S | re.I)
_HREF = re.compile(r'href="([^"]+)"', re.I)
SPLIT = re.compile(r"\s{2,}")


def latin1(body: bytes) -> str:
    try:
        return body.decode("utf-8")
    except UnicodeDecodeError:
        return body.decode("latin-1")


_RANGE = re.compile(
    r"^(?P<m1>[A-Za-z]+)\.?\s+(?P<d1>\d{1,2})"
    r"(?:\s*-\s*(?:(?P<m2>[A-Za-z]+)\.?\s+)?(?P<d2>\d{1,2}))?"
    r"(?:,\s*(?P<y>\d{4})|/(?P<yy>\d{2}))$"
)


def parse_trip_dates(text: str) -> tuple[date, date]:
    """'April 13-15, 2026', 'June 18, 2026', 'Nov 4-7/23', 'Feb 27 - Mar 2/24'."""
    s = " ".join(text.replace("\u2013", "-").replace("\u2011", "-").split())
    m = _RANGE.match(s)
    if not m or m["m1"].casefold() not in MONTHS or (m["m2"] and m["m2"].casefold() not in MONTHS):
        raise ValueError(f"not a date range: {text!r}")
    y = int(m["y"]) if m["y"] else 2000 + int(m["yy"])
    m1 = MONTHS[m["m1"].casefold()]
    m2 = MONTHS[m["m2"].casefold()] if m["m2"] else m1
    end = date(y, m2, int(m["d2"] or m["d1"]))
    return date(y - 1 if m1 > m2 else y, m1, int(m["d1"])), end


# ── Office of the Premier: out-of-province trips ──

_QUARTER_LINK = re.compile(r'href="([^"]*reports_expenses/(\d{4})_(\d{4})/q([1-4])\.html)"', re.I)
_DETAIL_FIELD = re.compile(r"<strong>\s*([^<]+?)\s*:?\s*</strong>\s*</td>\s*<td[^>]*>(.*?)</td>", re.S | re.I)


def quarter_end(fy_start_year: int, q: int) -> date:
    return {
        1: date(fy_start_year, 6, 30),
        2: date(fy_start_year, 9, 30),
        3: date(fy_start_year, 12, 31),
        4: date(fy_start_year + 1, 3, 31),
    }[q]


def parse_summary(page: str) -> list[dict[str, Any]]:
    out = []
    for tr in _TR.findall(page):
        tds = _TD.findall(tr)
        if len(tds) < 4:
            continue
        cells = [strip_tags(t) for t in tds]
        if not re.fullmatch(r"#?\d+", cells[0]):
            continue
        link = _HREF.search(tds[2])
        out.append(
            {
                "item": cells[0].lstrip("#"),
                "dates": cells[1],
                "trip": cells[2],
                "total": "".join(cells[3:]).replace(" ", ""),
                "detail": htmllib.unescape(link.group(1)) if link else None,
            }
        )
    return out


def parse_detail(page: str) -> dict[str, str]:
    return {
        strip_tags(k).rstrip(":").strip().casefold(): strip_tags(v) for k, v in _DETAIL_FIELD.findall(page)
    }


def premier_trips(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("index_url"))
    since = parse_date(ctx.param("since"))
    assert since is not None
    page = latin1(ctx.http.get(index).body)
    quarters = sorted(
        {(int(a), int(q), urllib.parse.urljoin(index, h)) for h, a, _b, q in _QUARTER_LINK.findall(page)}
    )
    if not quarters:
        raise SourceShapeError("Premier's reports page links no quarterly travel pages")
    out: list[Draft] = []
    for fy_year, q, qurl in quarters:
        if quarter_end(fy_year, q) < since:
            continue
        got = ctx.http.get(qurl, archive_as=ctx.archive_key())
        for row in parse_summary(latin1(got.body)):
            locator = f"{fy_year}-{str(fy_year + 1)[2:]}Q{q}#{row['item']}"
            detail: dict[str, str] = {}
            durl = urllib.parse.urljoin(qurl, row["detail"]) if row["detail"] else qurl
            if row["detail"]:
                detail = parse_detail(latin1(ctx.http.get(durl, archive_as=ctx.archive_key()).body))
            try:
                start, end = parse_trip_dates(row["dates"])
                amount = money(row["total"]) if row["total"] else money(detail.get("total"))
            except ValueError:
                ctx.quarantine("bad_date_or_amount", locator)
                continue
            if start < since:
                continue  # the previous premier's trip
            out.append(
                Draft(
                    record_type="travel",
                    title=detail.get("purpose") or row["trip"],
                    source_url=durl,
                    locator=locator,
                    extraction="html",
                    event_date=start,
                    period_start=start,
                    period_end=end,
                    fiscal_year=f"{fy_year}-{str(fy_year + 1)[2:]}",
                    amount=amount,
                    location=detail.get("destination(s)") or None,
                    details={
                        "air_fare": detail.get("air fare"),
                        "other_transportation": detail.get("other transportation"),
                        "accommodation_and_meals": detail.get("accommodation and meals"),
                        "other": detail.get("other"),
                        "dates_as_printed": row["dates"],
                        "note": "Out-of-province trips only; in-province travel is not in this disclosure.",
                    },
                    sha256=got.sha256,
                    office="premier",
                )
            )
    return out


# ── Office of the Premier: annual minister's expenses PDF ──

_ANNUAL_LINK = re.compile(r'href="([^"]*routinedisclosure/[^"]*\.pdf)"', re.I)
_DATE_RANGE = re.compile(
    r"Date Range:\s*([A-Z][a-z]+ \d{1,2}, \d{4})\s*-\s*([A-Z][a-z]+ \d{1,2}, \d{4})", re.I
)
_ITEM = re.compile(r"^\s*(?:∙\s*)?([A-Za-z'][A-Za-z' ,/()-]*?)\s{2,}(?:\$\s*)?(-|-?[\d,]+\.\d{2})\s*\$?\s*$")


def parse_annual(text: str) -> dict[str, Any]:
    """One premier's annual expenses page. Amounts print as '$1.00',
    '1.00$' or '-$' (nil) depending on the year."""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    name = next((ln.strip() for ln in lines if ln.strip().upper().startswith("THE HONOURABLE")), "")
    ranges = _DATE_RANGE.findall(" ".join(text.split()))
    items: dict[str, str] = {}
    total = None
    for ln in lines:
        m = _ITEM.match(ln.replace("∙", " ∙ "))
        if not m:
            continue
        label = " ".join(m.group(1).split())
        value = "0.00" if m.group(2) == "-" else m.group(2)
        if label.upper() == "TOTAL":
            total = value
        elif label.upper() not in ("ITEM", "AMOUNT"):
            items[label] = value
    return {
        "name": name,
        "range": ranges[0] if len(ranges) == 1 else None,
        "ranges": len(ranges),
        "items": items,
        "total": total,
    }


def premier_annual(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("index_url"))
    since = parse_date(ctx.param("since"))
    page = latin1(ctx.http.get(index).body)
    urls = sorted({urllib.parse.urljoin(index, h) for h in _ANNUAL_LINK.findall(page)})
    if not urls:
        raise SourceShapeError("Premier's reports page links no annual expense PDFs")
    out: list[Draft] = []
    for url in urls:
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        parsed = parse_annual("\n".join(pages))
        if parsed["ranges"] > 1:
            # A changeover year prints both premiers side by side; columns
            # cannot be told apart reliably in the text layer.
            ctx.quarantine("two_premiers_side_by_side", url)
            continue
        if not ctx.matches(parsed["name"]):
            continue  # another premier's year
        if not parsed["range"]:
            ctx.quarantine("no_date_range", url)
            continue
        start, end = parse_date(parsed["range"][0]), parse_date(parsed["range"][1])
        if since and end and end < since:
            continue
        fy = fiscal_year_of(start) if start else None
        rows = [*parsed["items"].items(), ("Total", parsed["total"])]
        for label, value in rows:
            if value is None:
                ctx.quarantine("no_total", url)
                continue
            out.append(
                Draft(
                    record_type="annual_expense_summary",
                    title=f"Minister's expenses {fy}: {label}",
                    source_url=url,
                    locator=f"{fy}:{label}",
                    extraction="pdf_text",
                    period_start=start,
                    period_end=end,
                    fiscal_year=fy,
                    amount=money(value),
                    is_cumulative=True,
                    details={
                        "note": "Annual totals; they overlap the per-trip travel records. Never add them."
                    },
                    sha256=got.sha256,
                    office="premier",
                )
            )
    return out


# ── Legislative Assembly: Report of Amounts Paid or Payable to Members ──

AMOUNTS_PAID = "https://www.gov.mb.ca/legislature/members/regulations/report_amounts_paid_{year}.pdf"
_NUMBER = re.compile(r"^-?[\d,]+\.\d{2}$|^-$")
AMOUNT_TABLES: dict[str, tuple[str, list[str]]] = {
    "compensation": (
        "INDEMNITY",
        [
            "members_indemnity",
            "premier_minister_salary_paid_or_accrued",
            "premier_minister_salary_withheld",
            "premier_minister_salary_total",
            "paid_under_fr_tp_act",
            "other_compensation",
            "severance_transition",
        ],
    ),
    "expenses_1": (
        "LIVING EXPENSES",
        ["temporary_residence_and_living", "commuting", "travel", "constituency_assistant_salaries"],
    ),
    "expenses_2": (
        "OFFICE RENT",
        [
            "constituency_office_rent",
            "constituency_expenses",
            "printing_and_mailing",
            "committee",
            "total_expenses",
        ],
    ),
}


def parse_amounts_paid(ctx: AdapterContext, pages: list[str]) -> dict[str, dict[str, str]]:
    found: dict[str, dict[str, str]] = {}
    for text in pages:
        upper = text.upper()
        kind = next((k for k, (marker, _c) in AMOUNT_TABLES.items() if marker in upper), None)
        if kind is None:
            continue
        columns = AMOUNT_TABLES[kind][1]
        for ln in text.splitlines():
            cells = [c.strip() for c in SPLIT.split(ln.strip()) if c.strip()]
            first_num = next((i for i, c in enumerate(cells) if _NUMBER.match(c)), None)
            if first_num is None or first_num == 0:
                continue
            name_cells = cells[:first_num]
            name = next(
                (
                    " ".join(name_cells[:k])
                    for k in range(len(name_cells), 0, -1)
                    if ctx.matches(" ".join(name_cells[:k]))
                ),
                None,
            )
            if name is None:
                continue
            values = cells[first_num:]
            if len(values) != len(columns):
                ctx.quarantine(f"unexpected_columns_{kind}", ln.strip()[:80])
                continue
            found[kind] = dict(zip(columns, values, strict=True))
    return found


def amounts_paid(ctx: AdapterContext) -> list[Draft]:
    out: list[Draft] = []
    last = ctx.today.year + (1 if ctx.today.month >= 4 else 0)
    for year in range(int(ctx.param("since_year")), last + 1):
        url = AMOUNTS_PAID.format(year=year)
        try:
            got = ctx.http.get(url, archive_as=ctx.archive_key())
        except FetchError as exc:
            if exc.status in (404, 410):
                continue  # not tabled yet
            raise
        if not got.body.startswith(b"%PDF"):
            continue  # the site answers a missing report with an HTML page (200)
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        tables = parse_amounts_paid(ctx, pages)
        if not tables:
            ctx.quarantine("member_not_in_report", url)
            continue
        fy = f"{year - 1}-{str(year)[2:]}"
        for kind, values in sorted(tables.items()):
            for col, raw in values.items():
                try:
                    amount = money(raw) if raw != "-" else Decimal("0.00")
                except ValueError:
                    ctx.quarantine("bad_amount", f"{year}:{col}")
                    continue
                if amount == 0:
                    continue
                out.append(
                    Draft(
                        record_type="member_compensation" if kind == "compensation" else "member_expense",
                        title=f"{col.replace('_', ' ').capitalize()} ({fy})",
                        source_url=url,
                        locator=f"{fy}:{col}",
                        extraction="pdf_text",
                        period_start=date(year - 1, 4, 1),
                        period_end=date(year, 3, 31),
                        fiscal_year=fy,
                        amount=amount,
                        is_cumulative=col in ("total_expenses", "premier_minister_salary_total"),
                        details={"table": kind, "note": "Annual amount paid or payable for the fiscal year."},
                        sha256=got.sha256,
                        office="member",
                    )
                )
    return out


# ── Disclosure of Contracts (Executive Council) ──

CONTRACTS_API = "https://web.gov.mb.ca/DisclosureOfContracts/json/en/contracts/{ba}"


def executive_council_contracts(ctx: AdapterContext) -> list[Draft]:
    ba = str(ctx.param("business_area", "2200"))
    since = parse_date(ctx.param("since"))
    assert since is not None
    out: list[Draft] = []
    last = int(fiscal_year_of(ctx.today)[:4]) + 1
    for year in range(since.year, last + 1):
        params = {"year": year, "month": 13, "orderby": "changeDate", "asc": "D", "top": 500, "skip": 0}
        got = ctx.http.get(CONTRACTS_API.format(ba=ba), params=params, archive_as=ctx.archive_key())
        rows = got.json()
        if not isinstance(rows, list):
            raise SourceShapeError("contracts API did not return a list")
        if len(rows) >= 500:
            raise SourceShapeError(f"contracts API returned a full page for {year}; paging needed")
        for r in rows:
            if str(r.get("businessArea")) != ba:
                continue
            number = str(r.get("contractNumber") or "")
            try:
                when = parse_date(r.get("contractDate"))
                amount = money(r.get("contractValue"))
            except ValueError:
                ctx.quarantine("bad_date_or_amount", number)
                continue
            if when is None or when < since:
                continue
            out.append(
                Draft(
                    record_type="contract",
                    title=str(r.get("description") or "Contract"),
                    source_url=f"{CONTRACTS_API.format(ba=ba)}/CSV?year={year}&month=13",
                    locator=f"{number}|{r.get('id')}",
                    extraction="json",
                    event_date=when,
                    amount=amount,
                    counterparty=r.get("vendorName"),
                    details={
                        "buying_department": r.get("baName"),
                        "category": r.get("category"),
                        "rationale": r.get("rationale"),
                        "previous_value": r.get("previousContractValue"),
                        "reporting_period": r.get("reportingPeriod"),
                        "note": "Department contract, not personal spending.",
                    },
                    sha256=got.sha256,
                    office=None,
                )
            )
    return sorted(out, key=lambda d: d.locator)


# ── Legislative Assembly: bills sponsored ──

_SESSION_DATES = re.compile(r'<p class="centersm">\(([A-Z][a-z]+ \d{1,2}, \d{4})')


def bill_rows(page: str) -> list[tuple[str, list[str]]]:
    """(section, raw cells) per table row. The bills index leaves many
    <td> elements unclosed, so cells are split on the opening tag."""
    out: list[tuple[str, list[str]]] = []
    section = ""
    for tr in _TR.findall(page):
        cells = [
            re.sub(r"</td>\s*$", "", c.strip(), flags=re.I)
            for c in re.split(r"<td[^>]*>", tr, flags=re.I)[1:]
        ]
        if len(cells) == 1:
            section = strip_tags(cells[0]) or section
            continue
        out.append((section, cells))
    return out


def bills_sponsored(ctx: AdapterContext) -> list[Draft]:
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        url = f"https://web2.gov.mb.ca/bills/{session}/index.php"
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        page = latin1(got.body)
        if "Sponsored by" not in page:
            raise SourceShapeError(f"{url}: no 'Sponsored by' column")
        opened = _SESSION_DATES.search(page)
        session_start = parse_date(opened.group(1)) if opened else None
        for section, cells in bill_rows(page):
            if len(cells) < 3:
                continue
            sponsor = strip_tags(re.split(r"<br\s*/?>", cells[1], flags=re.I)[0])
            if not ctx.matches(sponsor):
                continue
            number = strip_tags(cells[0])
            named = re.search(r"<(a|i)\b[^>]*>(.*?)</\1>", cells[2], re.S | re.I)
            title = strip_tags(named.group(2)) if named else strip_tags(cells[2])
            link = _HREF.search(cells[2])
            enacted = strip_tags(cells[4]) if len(cells) > 4 else ""
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {number}: {title}",
                    source_url=urllib.parse.urljoin(url, htmllib.unescape(link.group(1))) if link else url,
                    locator=f"{session}:{number}",
                    extraction="html",
                    period_start=session_start,
                    counterparty=f"Legislature {session}",
                    details={
                        "section": section,
                        "as_listed": strip_tags(cells[2]),
                        "enacted": enacted or None,
                        "session_index": url,
                    },
                    sha256=got.sha256,
                )
            )
    return out


# ── Elections Manitoba: candidate's financial statement (F922) ──

F922 = "https://www.electionsmanitoba.ca/en/Finance/ViewCandidateF922?candidateId={cid}&ref_candidateUploadFileTypeID=6"
_F922_LINE = re.compile(
    r"^\s*(3\d0|4[0-4]\d)\s{2,}(.+?)\s{2,}(?:line \d{3}\s+)?(?:\$\s+)?(-?[\d,]+\.\d{2})\b"
)
_F922_PERIOD = re.compile(r"([A-Z][a-z]+ \d{1,2}, \d{4})\s+To\s+([A-Z][a-z]+ \d{1,2}, \d{4})")
_F922_CANDIDATE = re.compile(r"Candidate:\s*(.+?)\s{2,}")


def parse_f922(pages: list[str]) -> dict[str, Any]:
    text = "\n".join(pages)
    flat = " ".join(text.split())
    cand = _F922_CANDIDATE.search(text)
    period = _F922_PERIOD.search(flat)
    lines: dict[str, tuple[str, str]] = {}
    for page in pages:
        if "Statement of Income" not in page:
            continue
        for ln in page.splitlines():
            m = _F922_LINE.match(ln)
            if m:
                lines.setdefault(m.group(1), (" ".join(m.group(2).split()), m.group(3)))
    return {
        "candidate": cand.group(1).strip() if cand else "",
        "period": period.groups() if period else None,
        "final": "FINAL" in text[:400].upper(),
        "lines": lines,
    }


def candidate_statements(ctx: AdapterContext) -> list[Draft]:
    out: list[Draft] = []
    for cid in ctx.param("candidate_ids", []):
        url = F922.format(cid=cid)
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        if not got.body.startswith(b"%PDF"):
            raise SourceShapeError(f"{url}: not a PDF")
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        f = parse_f922(pages)
        if not ctx.matches(f["candidate"]):
            ctx.quarantine("statement_names_someone_else", url)
            continue
        start, end = (parse_date(f["period"][0]), parse_date(f["period"][1])) if f["period"] else (None, None)
        for line, (label, value) in sorted(f["lines"].items()):
            try:
                amount = money(value)
            except ValueError:
                ctx.quarantine("bad_amount", f"{cid}:{line}")
                continue
            out.append(
                Draft(
                    record_type="campaign_finance",
                    title=f"Candidate statement line {line}: {label}",
                    source_url=url,
                    locator=f"{cid}:{line}",
                    extraction="pdf_text",
                    period_start=start,
                    period_end=end,
                    amount=amount,
                    is_cumulative=line in ("390", "430", "440"),
                    details={
                        "line": line,
                        "statement": "final" if f["final"] else "as filed",
                        "note": "Candidacy-period totals from Form 922; contributors are not named here.",
                    },
                    sha256=got.sha256,
                    office=None,
                )
            )
    return out


# ── Ethics Commissioner: filings, gifts, private air travel ──

ETHICS_POST = "https://www.ethicsmanitoba.ca/PublicDisclosure/GetPdfFileNames"
_GIFT_FIELDS = {
    "giver": re.compile(r"Name of person or organization who gave the gift or benefit\s*:\s*(.+)"),
    "date_received": re.compile(r"Date received\s*:\s*(.+)"),
    "description": re.compile(r"Description of gift or benefit\s*:\s*(.+)"),
    "circumstances": re.compile(r"Circumstances under which gift or benefit was received\s*:\s*(.+)"),
    "recipient": re.compile(r"Recipient of gift or benefit\s*:\s*(.+)"),
    "over_1000": re.compile(r"value exceeding \$1,000.*?\?\s*(Yes|No)", re.S),
}


def parse_disclosure_pdf(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, rx in _GIFT_FIELDS.items():
        m = rx.search(text)
        if m:
            out[key] = " ".join(m.group(1).split())
    for line in text.splitlines():
        if ":" in line and "travel" in line.casefold() and len(line) < 200:
            k, _, v = line.partition(":")
            if v.strip():
                out.setdefault(" ".join(k.split()).casefold(), " ".join(v.split()))
    return out


def ethics_filings(ctx: AdapterContext) -> list[Draft]:
    got = ctx.http.post(ETHICS_POST, data={"SelectedMember": str(ctx.param("member_value"))})
    page = got.text()
    if "Statement Name" not in page:
        raise SourceShapeError("ethics filings response has no table")
    out: list[Draft] = []
    for tr in _TR.findall(page):
        tds = _TD.findall(tr)
        if len(tds) < 5:
            continue
        published_raw, member, statement, constituency = (strip_tags(t) for t in tds[:4])
        if not ctx.matches(member):
            continue
        link = _HREF.search(tds[4])
        if not link:
            ctx.quarantine("filing_without_link", statement)
            continue
        url = htmllib.unescape(link.group(1))
        try:
            m = re.fullmatch(r"(\d{2})/(\d{2})/(\d{4})", published_raw)
            published = date(int(m[3]), int(m[1]), int(m[2])) if m else parse_date(published_raw)
        except ValueError:
            ctx.quarantine("bad_date", url)
            continue
        low = statement.casefold()
        kind = (
            "gift" if "gift" in low else "private_air_travel" if "travel" in low else "disclosure_statement"
        )
        fields: dict[str, str] = {}
        sha = None
        event = published
        if kind != "disclosure_statement":
            pdf = ctx.http.get(url, archive_as=ctx.archive_key())
            sha = pdf.sha256
            pages = _pages(pdf.body)
            fields = parse_disclosure_pdf("\n".join(pages)) if has_text_layer(pages) else {}
            try:
                event = parse_date(fields.get("date_received")) or published
            except ValueError:
                event = published
        title = statement
        if kind == "gift" and fields.get("description"):
            title = f"Gift: {fields['description']}"
        out.append(
            Draft(
                record_type=kind,
                title=title,
                source_url=url,
                locator=urllib.parse.unquote(url.rsplit("/", 2)[-2] + "/" + url.rsplit("/", 1)[-1]),
                extraction="html" if kind == "disclosure_statement" else "pdf_text",
                event_date=event,
                counterparty=fields.get("giver"),
                details={
                    "published": published,
                    "statement": statement,
                    "constituency": constituency,
                    **{k: v for k, v in fields.items() if k != "giver"},
                },
                sha256=sha,
            )
        )
    return sorted(out, key=lambda d: d.locator)
