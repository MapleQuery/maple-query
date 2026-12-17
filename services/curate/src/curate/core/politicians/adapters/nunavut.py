"""Nunavut sources for Premier John Main.

Nunavut publishes almost everything as tabled-document PDFs on
assembly.nu.ca (the GN's own site is behind a bot wall, and there is no
open data portal). Each adapter reads the Assembly's tabled-document list
for the sessions in `sessions` (Drupal taxonomy ids), finds the report by
its title, and parses the text layer:

- Ministerial Benefits Report (Premier's annual report under LAECA s.36):
  per-minister totals by benefit, current fiscal year column only.
- MLA Indemnity Report (Clerk's annual Members' Expenditures Report):
  per-member indemnity / constituency / House-provided totals and the
  per-trip constituency travel rows.
- Tabled documents whose originator is the premier.
"""

from __future__ import annotations

import io
import re
from datetime import date
from decimal import Decimal
from typing import Any
from urllib.parse import unquote, urljoin

from curate.clients.http import BROWSER_UA
from curate.core.politicians.adapters._common import (
    fiscal_year_of,
    has_text_layer,
    parse_date,
    pdf_pages,
    strip_tags,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money

ASSEMBLY = "https://assembly.nu.ca"
TABLED = f"{ASSEMBLY}/tabled-documents"
BROWSER = {"User-Agent": BROWSER_UA}

_ROW = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S)
_CELL = re.compile(r'<td headers="view-([a-z-]+)-table-column"[^>]*>(.*?)</td>', re.S)
_LINK = re.compile(r'<a href="([^"]+\.pdf)"[^>]*>(.*?)</a>', re.S)
_TIME = re.compile(r'<time datetime="(\d{4}-\d{2}-\d{2})')
_AMOUNT = re.compile(r"\(?-?\$?\s*[\d,]+\.\d{2}\s*\$?\)?|-\$")
_WS = re.compile(r"\s+")


def _squash(text: Any) -> str:
    return _WS.sub(" ", str(text or "")).strip()


def tabled_rows(ctx: AdapterContext) -> list[dict[str, Any]]:
    """Every row of the tabled-document list for the configured sessions:
    number, date, originator, title, absolute PDF url."""
    out: list[dict[str, Any]] = []
    for tid in ctx.param("sessions", []):
        body = ctx.http.get(TABLED, params={"tid": tid}, headers=BROWSER).text()
        if "views-field-field-document-number" not in body:
            raise SourceShapeError(f"tabled documents (tid={tid}) has no document table")
        for row in _ROW.findall(body):
            cells = dict(_CELL.findall(row))
            if "field-document-number" not in cells:
                continue
            link = _LINK.search(cells.get("upload", ""))
            when = _TIME.search(cells.get("field-td-date", ""))
            out.append(
                {
                    "number": strip_tags(cells.get("field-document-number", "")),
                    "date": parse_date(when.group(1)) if when else None,
                    "originator": strip_tags(cells.get("field-originator", "")),
                    "title": strip_tags(link.group(2)) if link else "",
                    "url": urljoin(ASSEMBLY, link.group(1)) if link else "",
                }
            )
    return out


def _find_reports(ctx: AdapterContext, pattern: str) -> list[dict[str, Any]]:
    rx = re.compile(pattern, re.I)
    found = [r for r in tabled_rows(ctx) if r["url"] and rx.search(r["title"] + " " + unquote(r["url"]))]
    found.sort(key=lambda r: r["url"])
    return found


def _fy_label(start_year: int) -> str:
    return f"{start_year}-{str(start_year + 1)[2:]}"


# ── Ministerial Benefits Report ──

_FY_END = re.compile(r"FISCAL\s+YEAR\s+ENDING\s+31\s+MARCH\s+(\d{4})", re.I)
_HON = re.compile(r"^\s*Hon[.,]\s+(.+?)\s{2,}(.+?)\s*$")
_SECTIONS: tuple[tuple[str, str, str], ...] = (
    ("Accommodation in Iqaluit", "temporary_accommodation", "Temporary accommodation in Iqaluit"),
    ("Home Travel", "home_travel", "Home travel (minister and dependants)"),
    ("Blind Trust", "blind_trust", "Blind trust costs"),
    ("Employer Paid Benefits", "employer_paid_benefits", "Employer-paid benefit premiums"),
    ("Spousal Travel", "spousal_travel", "Spousal travel"),
    ("Entertainment Allowance", "entertainment_allowance", "Ministerial entertainment allowance"),
)


def parse_ministerial_benefits(
    ctx: AdapterContext, text: str
) -> tuple[str, list[tuple[str, str, list[str]]]]:
    """(fiscal year, [(section key, section label, cells)]) for lines naming
    the person. `cells` are the columns after the name; the first is the
    report's own fiscal year."""
    m = _FY_END.search(text)
    if not m:
        raise SourceShapeError("benefits report has no 'fiscal year ending 31 March YYYY'")
    fy = _fy_label(int(m.group(1)) - 1)
    section: tuple[str, str] | None = None
    rows: list[tuple[str, str, list[str]]] = []
    for line in text.splitlines():
        for needle, key, label in _SECTIONS:
            if needle.lower() in line.lower():
                section = (key, label)
                break
        hon = _HON.match(line)
        if not hon or not ctx.matches(hon.group(1)):
            continue
        if section is None:
            ctx.quarantine("row_before_any_section", line.strip()[:80])
            continue
        rows.append((section[0], section[1], re.split(r"\s{2,}", hon.group(2).strip())))
    return fy, rows


def ministerial_benefits(ctx: AdapterContext) -> list[Draft]:
    """One record per benefit per fiscal year (the report's own year; the
    prior-year column repeats last year's report)."""
    out: list[Draft] = []
    for rep in _find_reports(ctx, str(ctx.param("title_pattern", r"Ministerial\s*Benefits\s*Report"))):
        got = ctx.http.get(rep["url"], headers=BROWSER, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", rep["url"])
            continue
        fy, rows = parse_ministerial_benefits(ctx, "\n".join(pages))
        start = date(int(fy[:4]), 4, 1)
        end = date(int(fy[:4]) + 1, 3, 31)
        breakdown: dict[str, str] = {}
        totals: dict[str, tuple[str, str]] = {}
        for key, label, cells in rows:
            if key == "home_travel" and len(cells) >= 4:
                breakdown = {
                    "own_trips": cells[0],
                    "own_travel_total": cells[1],
                    "dependant_trips": cells[2],
                    "dependant_travel_total": cells[3],
                }
                continue
            if key not in totals:
                totals[key] = (label, cells[0] if cells else "")
        for key, (label, raw) in totals.items():
            if raw.upper().startswith("N/A"):
                continue  # benefit not paid / reported elsewhere
            try:
                amount = money(raw.replace("S", "$"))
            except ValueError:
                ctx.quarantine("bad_amount", f"{fy}:{key}:{raw}")
                continue
            details: dict[str, Any] = {"benefit": label, "tabled_document": rep["number"]}
            if key == "home_travel":
                details.update(breakdown)
            out.append(
                Draft(
                    record_type="ministerial_benefit",
                    title=f"{label}, fiscal {fy}",
                    source_url=rep["url"],
                    locator=f"{fy}:{key}",
                    extraction="pdf_text",
                    period_start=start,
                    period_end=end,
                    fiscal_year=fy,
                    amount=amount,
                    details=details,
                    sha256=got.sha256,
                    office=None,
                )
            )
    return out


# ── MLA Indemnity Report (Members' Expenditures Report) ──

_TITLE_FY = re.compile(r"FY\s*(\d{2})-(\d{2})")
_PERIOD = re.compile(r"April\s+1,\s+(\d{4})\s+to\s+March\s+31,\s+(\d{4})")
_TRIP = re.compile(
    r"^\s*(?P<purpose>\S.*?)\s{2,}(?P<frm>\S.*?)\s{2,}(?P<to>\S.*?)\s{2,}"
    r"(?P<dep>\d{1,2}-[A-Za-z]{3}-\d{2})\s+(?P<ret>\d{1,2}-[A-Za-z]{3}-\d{2})\s+(?P<amts>.*)$"
)
_MONEY = re.compile(r"[\d,]+\.\d{2}")


def _plain_pages(body: bytes) -> list[str]:
    from pypdf import PdfReader

    return [(p.extract_text() or "") for p in PdfReader(io.BytesIO(body)).pages]


def _amounts(line: str) -> list[Decimal]:
    out: list[Decimal] = []
    for tok in re.findall(r"[\d,]+\.\d{2}|(?<![\d.])-(?=\$)", line):
        out.append(Decimal(0) if tok == "-" else Decimal(tok.replace(",", "")))
    return out


def _member_page(ctx: AdapterContext, plain: list[str]) -> int | None:
    for i, text in enumerate(plain):
        m = re.search(r"^Member\s*\n(.+)$", text, re.M)
        if m and ctx.matches(m.group(1)):
            return i
    return None


def mla_indemnity(ctx: AdapterContext) -> list[Draft]:
    """Annual totals (indemnities, constituency work expenses, resources
    provided by the House: all `is_cumulative`) plus one record per
    constituency trip, for each report from fiscal `since_fy`."""
    since_fy = str(ctx.param("since_fy"))
    out: list[Draft] = []
    for rep in _find_reports(ctx, str(ctx.param("title_pattern", r"MLA[\s_-]*Indemnity[\s_-]*Report"))):
        named = _TITLE_FY.search(rep["title"] + " " + unquote(rep["url"]))
        if named and f"20{named.group(1)}-{named.group(2)}" < since_fy:
            continue  # older than the window: not fetched
        got = ctx.http.get(rep["url"], headers=BROWSER, archive_as=ctx.archive_key())
        plain = _plain_pages(got.body)
        if not has_text_layer(plain):
            ctx.quarantine("scanned_pdf_no_text_layer", rep["url"])
            continue
        period = _PERIOD.search("\n".join(plain[:3]))
        if not period:
            raise SourceShapeError(f"{rep['url']}: no 'April 1, YYYY to March 31, YYYY' period")
        fy = _fy_label(int(period.group(1)))
        if fy < since_fy:
            continue
        start, end = date(int(period.group(1)), 4, 1), date(int(period.group(2)), 3, 31)
        idx = _member_page(ctx, plain)
        if idx is None:
            ctx.quarantine("member_not_in_report", f"{fy} {rep['url']}")
            continue
        page = plain[idx]
        base = {"tabled_document": rep["number"], "page": idx + 1}
        out.extend(_indemnity_totals(ctx, page, fy, start, end, rep["url"], got.sha256, base))
        layout = pdf_pages(got.body)[idx]
        out.extend(_indemnity_trips(ctx, layout, fy, rep["url"], got.sha256, base))
    return out


def _indemnity_totals(
    ctx: AdapterContext,
    page: str,
    fy: str,
    start: date,
    end: date,
    url: str,
    sha: str,
    base: dict[str, Any],
) -> list[Draft]:
    lines = page.splitlines()
    try:
        hdr = next(i for i, ln in enumerate(lines) if ln.startswith("Basic Indemnity"))
        bud = next(i for i, ln in enumerate(lines) if ln.startswith("Constituency Work Expense Budget"))
    except StopIteration:
        ctx.quarantine("member_page_without_totals", f"{fy}")
        return []
    indemnity = _amounts(lines[hdr + 1])
    spent = _amounts(lines[bud - 1])
    budget = _amounts(lines[bud])
    surplus_line = lines[bud + 1] if bud + 1 < len(lines) else ""
    surplus = _amounts(surplus_line)
    if not indemnity or len(spent) < 2 or not budget or not surplus:
        ctx.quarantine("unparseable_totals", fy)
        return []
    sign = -1 if "(" in surplus_line.split("Surplus/(Deficit)")[-1] else 1
    if budget[0] - sign * surplus[0] != spent[0]:
        ctx.quarantine("constituency_total_does_not_reconcile", fy)
        return []
    rows = [
        ("indemnities_total", "Indemnities and allowances paid (total)", indemnity[-1]),
        ("constituency_work_expenses", "Constituency work expenses (total)", spent[0]),
        ("house_provided_resources", "Resources provided by the Legislative Assembly (total)", spent[1]),
    ]
    return [
        Draft(
            record_type="member_expense_total",
            title=f"{label}, fiscal {fy}",
            source_url=url,
            locator=f"{fy}:{key}",
            extraction="pdf_text",
            period_start=start,
            period_end=end,
            fiscal_year=fy,
            amount=amount,
            is_cumulative=True,
            details={**base, "constituency_budget": str(budget[0])} if key != "indemnities_total" else base,
            sha256=sha,
            office="member",
        )
        for key, label, amount in rows
    ]


def _indemnity_trips(
    ctx: AdapterContext, layout: str, fy: str, url: str, sha: str, base: dict[str, Any]
) -> list[Draft]:
    i = layout.find("Purpose of Travel")
    if i < 0:
        ctx.quarantine("no_travel_table", fy)
        return []
    out: list[Draft] = []
    for line in layout[i:].splitlines()[1:]:
        if line.strip().startswith(("Total", "Grand Total")):
            break
        m = _TRIP.match(line)
        if not m:
            continue
        loc = f"{fy}:{m['dep']}:{m['ret']}:{_squash(m['frm'])}:{_squash(m['to'])}"
        try:
            dep, ret = parse_date(m["dep"]), parse_date(m["ret"])
        except ValueError:
            ctx.quarantine("bad_trip_date", loc)
            continue
        parts = [Decimal(x.replace(",", "")) for x in _MONEY.findall(m["amts"])]
        if not parts:
            ctx.quarantine("trip_without_amount", loc)
            continue
        out.append(
            Draft(
                record_type="constituency_travel",
                title=f"{_squash(m['purpose'])}: {_squash(m['frm'])} to {_squash(m['to'])}",
                source_url=url,
                locator=loc,
                extraction="pdf_text",
                event_date=dep,
                period_start=dep,
                period_end=ret,
                fiscal_year=fiscal_year_of(dep) if dep else fy,
                amount=sum(parts, Decimal(0)),
                location=_squash(m["to"]),
                details={**base, "from": _squash(m["frm"]), "cost_lines": [str(p) for p in parts]},
                sha256=sha,
                office="member",
            )
        )
    return out


# ── Tabled documents originated by the premier ──

_MEMBER_NAME = re.compile(r"\|([^|]+?)\|Constituency:\s*\|")


def _assembly_members(ctx: AdapterContext) -> list[str]:
    body = ctx.http.get(f"{ASSEMBLY}/members/mla", headers=BROWSER).text()
    flat = re.sub(r"(\|\s*)+", "|", re.sub(r"<[^>]+>", "|", body))
    names = [re.sub(r"^(Honourable|Hon\.)\s+", "", _squash(n)) for n in _MEMBER_NAME.findall(flat)]
    if not names:
        raise SourceShapeError("members page lists no members")
    return names


def tabled_documents(ctx: AdapterContext) -> list[Draft]:
    """The list names originators by surname only ('Main'). A row counts
    only when the current members page has exactly one member with that
    surname and that member is the person (one of `names`)."""
    surname = str(ctx.param("originator"))
    members = [n for n in _assembly_members(ctx) if n.split()[-1].casefold() == surname.casefold()]
    if len(members) != 1 or not ctx.matches(members[0]):
        raise SourceShapeError(
            f"originator {surname!r} is not unique to the person among current members: {members}"
        )
    out: list[Draft] = []
    for r in tabled_rows(ctx):
        if r["originator"].casefold() != surname.casefold():
            continue
        if not r["url"] or not r["number"]:
            ctx.quarantine("row_without_document", r["number"])
            continue
        out.append(
            Draft(
                record_type="tabled_document",
                title=r["title"] or r["number"],
                source_url=r["url"],
                locator=f"TD {r['number']}",
                extraction="html",
                event_date=r["date"],
                details={"document_number": r["number"], "originator": r["originator"], "member": members[0]},
                office=None,
            )
        )
    out.sort(key=lambda d: (d.event_date or date.min, d.locator))
    return out
