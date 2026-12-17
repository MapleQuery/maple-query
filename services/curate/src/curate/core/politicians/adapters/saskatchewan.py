"""Saskatchewan sources for the Premier (Scott Moe).

- Executive Council's ministerial travel disclosure on saskatchewan.ca:
  out-of-province trips (an HTML table per half year, one row per trip)
  and in-province travel (a PDF per minister per quarter, one page per
  month), both served through the Publications Centre API.
- Legislative Assembly: annual Members' Accountability and Disclosure
  Reports (PDF per member per fiscal year), totals per directive.
- Legislative Assembly: Progress of Bills PDFs (sponsor per bill).

Conflict-of-interest statements and candidate returns are scanned images
(no text layer), so they are declared `pending` in sk.toml, not read.
"""

from __future__ import annotations

import html as htmllib
import re
import urllib.parse
from datetime import date
from typing import Any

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


_H2 = re.compile(r"<h2[^>]*>(.*?)</h2>", re.S | re.I)
_TR = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S | re.I)
_TD = re.compile(r"<td[^>]*>(.*?)</td>", re.S | re.I)
_HREF = re.compile(r'href="([^"]+)"', re.I)
_FORMAT_ID = re.compile(r"/products/(\d+)/formats/(\d+)/")
SPLIT = re.compile(r"\s{2,}")


def table_rows(page: str) -> list[tuple[str, list[str], list[str]]]:
    """(section heading, cell texts, links) for every table row, in page order."""
    out: list[tuple[str, list[str], list[str]]] = []
    pieces = _H2.split(page)
    # pieces: [before, h2, body, h2, body, ...]
    for i in range(1, len(pieces), 2):
        heading = strip_tags(pieces[i])
        for tr in _TR.findall(pieces[i + 1]):
            cells = [strip_tags(td) for td in _TD.findall(tr)]
            links = [htmllib.unescape(h) for h in _HREF.findall(tr)]
            if cells:
                out.append((heading, cells, links))
    return out


_RANGE = re.compile(
    r"^(?P<m1>[A-Za-z]+)\.?\s+(?P<d1>\d{1,2})"
    r"(?:\s*[-\u2013\u2011]\s*(?:(?P<m2>[A-Za-z]+)\.?\s+)?(?P<d2>\d{1,2}))?,?\s+(?P<y>\d{4})$"
)


def parse_date_range(text: str) -> tuple[date, date]:
    """'Nov. 10-12, 2025', 'Feb. 25 - Mar. 6, 2026', 'December 16, 2024'."""
    s = " ".join(text.replace("\u2011", "-").replace("\u2013", "-").split())
    m = _RANGE.match(s)
    if not m or m["m1"].casefold() not in MONTHS or (m["m2"] and m["m2"].casefold() not in MONTHS):
        raise ValueError(f"not a date range: {text!r}")
    y = int(m["y"])
    m1 = MONTHS[m["m1"].casefold()]
    m2 = MONTHS[m["m2"].casefold()] if m["m2"] else m1
    end = date(y, m2, int(m["d2"] or m["d1"]))
    start = date(y - 1 if m1 > m2 else y, m1, int(m["d1"]))
    return start, end


_PERIOD = re.compile(r"([A-Z][a-z]+ \d{1,2}(?:, \d{4})?)\s+to\s+([A-Z][a-z]+ \d{1,2}, \d{4})")


def section_period(heading: str) -> tuple[date | None, date | None]:
    m = _PERIOD.search(heading)
    if not m:
        return None, None
    end = parse_date(m.group(2))
    assert end is not None
    first = m.group(1) if "," in m.group(1) else f"{m.group(1)}, {end.year}"
    return parse_date(first), end


# ── Out-of-province ministerial travel (one row per trip) ──


def out_of_province_travel(ctx: AdapterContext) -> list[Draft]:
    url = str(ctx.param("page_url"))
    got = ctx.http.get(url, archive_as=ctx.archive_key())
    rows = table_rows(got.text())
    if not any(len(c) >= 6 and c[1].startswith("Minister") for _h, c, _l in rows):
        raise SourceShapeError("out-of-province page has no Minister/Date/Destination table")
    out: list[Draft] = []
    for heading, cells, links in rows:
        if len(cells) < 6:
            continue
        # A joint trip lists every minister in one cell ("Hon. A, Premier Hon. B, ...").
        travellers = [p.strip() for p in re.split(r"(?=\bHon\.\s)", cells[1]) if p.strip()]
        if not any(ctx.matches(t) for t in travellers):
            continue
        others = [t for t in travellers if not ctx.matches(t)]
        report = next((h for h in links if "/formats/" in h), None)
        fid = _FORMAT_ID.search(report or "")
        locator = f"format:{fid.group(2)}" if fid else f"{heading}|{cells[2]}|{cells[3]}"
        try:
            start, end = parse_date_range(cells[2])
            amount = money(cells[5])
        except ValueError:
            ctx.quarantine("bad_date_or_amount", locator)
            continue
        p_start, p_end = section_period(heading)
        outside = bool(p_start and p_end and not (p_start <= start <= p_end))
        out.append(
            Draft(
                record_type="travel",
                title=cells[4] or "Out-of-province travel",
                source_url=report.replace(":443/", "/") if report else url,
                locator=locator,
                extraction="html",
                event_date=start,
                period_start=start,
                period_end=end,
                fiscal_year=fiscal_year_of(start),
                amount=amount,
                location=cells[3] or None,
                details={
                    "ministry": cells[0],
                    "minister_as_printed": cells[1],
                    "joint_trip_with": others or None,
                    "note": "Cost is for the whole trip as reported, including the other ministers listed."
                    if others
                    else None,
                    "dates_as_printed": cells[2],
                    "reporting_period": heading,
                    "date_outside_reporting_period": outside or None,
                    "disclosure_page": url,
                },
                sha256=got.sha256,
                office=str(ctx.param("office", "premier")),
            )
        )
    return out


# ── In-province ministerial travel (PDF per quarter, page per month) ──

_PDF_FIELD = re.compile(r"^\s*(Ministry|Minister|Month)\s{2,}(.+?)\s*$", re.M)
_PDF_LINE = re.compile(r"^\s*(.+?)\s{2,}(-?\$[\d,]+\.\d{2})\s*$")


def parse_in_province_page(text: str) -> dict[str, Any] | None:
    fields = {k: v.strip() for k, v in _PDF_FIELD.findall(text)}
    if "Month" not in fields:
        return None
    items: dict[str, str] = {}
    total = None
    for ln in text.splitlines():
        m = _PDF_LINE.match(ln)
        if not m:
            continue
        label = " ".join(m.group(1).split())
        if label.upper() == "TOTAL":
            total = m.group(2)
        else:
            items[label] = m.group(2)
    return {**fields, "items": items, "total": total}


def in_province_travel(ctx: AdapterContext) -> list[Draft]:
    url = str(ctx.param("page_url"))
    page = ctx.http.get(url).text()
    rows = table_rows(page)
    if not rows:
        raise SourceShapeError("in-province page has no tables")
    out: list[Draft] = []
    for heading, cells, links in rows:
        if len(cells) < 2 or not ctx.matches(cells[1]):
            continue
        report = next((h for h in links if "/formats/" in h), None)
        if not report:
            ctx.quarantine("row_without_report_link", heading)
            continue
        report = report.replace(":443/", "/")
        got = ctx.http.get(report, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", report)
            continue
        fid = _FORMAT_ID.search(report)
        for text in pages:
            parsed = parse_in_province_page(text)
            if parsed is None:
                continue
            if not ctx.matches(parsed.get("Minister")):
                ctx.quarantine("page_names_someone_else", f"{report} {parsed.get('Minister')}")
                continue
            try:
                month = parse_date(f"1 {parsed['Month']}")
                amount = money(parsed["total"])
            except ValueError:
                ctx.quarantine("bad_month_or_total", f"{report} {parsed.get('Month')}")
                continue
            assert month is not None
            nxt = date(month.year + (month.month == 12), month.month % 12 + 1, 1)
            out.append(
                Draft(
                    record_type="travel",
                    title=f"In-province travel and expenses, {parsed['Month']}",
                    source_url=report,
                    locator=f"format:{fid.group(2) if fid else report}:{month.isoformat()[:7]}",
                    extraction="pdf_text",
                    period_start=month,
                    period_end=date.fromordinal(nxt.toordinal() - 1),
                    fiscal_year=fiscal_year_of(month),
                    amount=amount,
                    details={
                        **dict(parsed["items"]),
                        "ministry": parsed.get("Ministry"),
                        "reporting_period": heading,
                    },
                    sha256=got.sha256,
                    office=str(ctx.param("office", "premier")),
                )
            )
    return out


# ── Members' Accountability and Disclosure Reports (annual, per directive) ──

_DIRECTIVE = re.compile(
    r"DIRECTIVE\s+#\s*([\d.]+)\s*-\s*(.+?)\s{2,}(\d{4})-(\d{4})\s+TOTAL:\s+(-?\$?[\d,]+\.\d{2})"
)


def member_row_links(ctx: AdapterContext, page: str, contains: str) -> list[str]:
    for _heading, cells, links in table_rows(page):
        if cells and ctx.matches(cells[0]):
            return [h for h in links if contains in h]
    # the disclosure page keeps its table outside any <h2> section
    for tr in _TR.findall(page):
        cells = [strip_tags(td) for td in _TD.findall(tr)]
        if cells and ctx.matches(cells[0]):
            return [htmllib.unescape(h) for h in _HREF.findall(tr) if contains in h]
    return []


def parse_accountability(pages: list[str]) -> tuple[str, dict[str, tuple[str, str]]]:
    """(name line, {directive number: (label, total)}) from the report."""
    name = ""
    totals: dict[str, tuple[str, str]] = {}
    for text in pages:
        lines = [ln for ln in text.splitlines() if ln.strip()]
        if lines and not name:
            name = SPLIT.split(lines[0].strip())[0]
        for m in _DIRECTIVE.finditer(text):
            totals.setdefault(m.group(1), (" ".join(m.group(2).split()), m.group(5)))
    return name, totals


def accountability_reports(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("index_url"))
    page = ctx.http.get(index).text()
    links = member_row_links(ctx, page, "/AccountabilityReports/")
    if not links:
        raise SourceShapeError("disclosure page has no accountability reports for the member")
    since = str(ctx.param("since_fy", "2000-01"))
    out: list[Draft] = []
    for url in sorted(set(links)):
        fy_m = re.search(r"/AccountabilityReports/(\d{4}-\d{2})/", url)
        if not fy_m or fy_m.group(1) < since:
            continue
        fy = fy_m.group(1)
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        name, totals = parse_accountability(pages)
        if not ctx.matches(name):
            ctx.quarantine("report_names_someone_else", url)
            continue
        start = date(int(fy[:4]), 4, 1)
        for num, (label, total) in sorted(
            totals.items(), key=lambda kv: [int(x) for x in kv[0].split(".") if x]
        ):
            try:
                amount = money(total)
            except ValueError:
                ctx.quarantine("bad_total", f"{url} #{num}")
                continue
            out.append(
                Draft(
                    record_type="mla_expense",
                    title=f"{label.title()} (directive #{num}), {fy}",
                    source_url=url,
                    locator=f"{fy}:{num}",
                    extraction="pdf_text",
                    period_start=start,
                    period_end=date(start.year + 1, 3, 31),
                    fiscal_year=fy,
                    amount=amount,
                    details={
                        "directive": num,
                        "note": "Annual total for the directive; line items are in the PDF.",
                    },
                    sha256=got.sha256,
                    office="member",
                )
            )
    return out


# ── Progress of Bills (sponsor per bill) ──

_SESSION = re.compile(r"(\d+)(?:st|nd|rd|th)\s+Legislature\s+(\d+)(?:st|nd|rd|th)\s+Session")
_MDY = re.compile(r"^[A-Z][a-z]{2} \d{2}, \d{4}$")


def parse_progress_of_bills(ctx: AdapterContext, pages: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for text in pages:
        lines = text.splitlines()
        for i, ln in enumerate(lines):
            cells = SPLIT.split(ln.strip())
            idx = next((j for j, c in enumerate(cells) if ctx.matches(c)), None)
            if idx is None or not cells[0].isdigit():
                continue
            title_cells = [c for c in cells[1:idx] if c not in ("EN", "*")]
            col = ln.index(cells[idx])
            # wrapped title lines sit left of the member column
            for nxt in lines[i + 1 : i + 5]:
                if not nxt.strip() or SPLIT.split(nxt.strip())[0].isdigit():
                    break
                left = nxt[:col].strip()
                if left and not _MDY.match(left):
                    title_cells.append(left)
            dates = [c for c in cells[idx + 1 :] if _MDY.match(c)]
            out.append(
                {
                    "number": cells[0],
                    "title": " ".join(" ".join(title_cells).split()),
                    "member": cells[idx],
                    "first_reading": dates[0] if dates else None,
                    "row": " | ".join(cells[idx + 1 :]),
                }
            )
    return out


def progress_of_bills(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("bills_page"))
    page = ctx.http.get(index).text()
    pdfs = sorted(
        {
            urllib.parse.urljoin(index, h)
            for h in _HREF.findall(page)
            if "progress" in h.lower() and h.endswith(".pdf")
        }
    )
    if not pdfs:
        raise SourceShapeError("bills page links no Progress of Bills PDF")
    since_year = int(ctx.param("since_year", 0))
    out: list[Draft] = []
    for url in pdfs:
        year = re.search(r"(?<!\d)((?:19|20)\d{2})(?!\d)", url.rsplit("/", 1)[-1])
        if year and int(year.group(1)) < since_year:
            continue  # archived sessions from before the member's first election
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        sess = _SESSION.search(" ".join(pages[0].split()))
        session = f"{sess.group(1)}L{sess.group(2)}S" if sess else url.rsplit("/", 2)[-2]
        for b in parse_progress_of_bills(ctx, pages):
            try:
                intro = parse_date(b["first_reading"]) if b["first_reading"] else None
            except ValueError:
                ctx.quarantine("bad_date", f"{session}:{b['number']}")
                continue
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {b['number']}: {b['title']}",
                    source_url=url,
                    locator=f"{session}:{b['number']}",
                    extraction="pdf_text",
                    event_date=intro,
                    counterparty=session,
                    details={"progress_as_printed": b["row"]},
                    sha256=got.sha256,
                )
            )
    return out
