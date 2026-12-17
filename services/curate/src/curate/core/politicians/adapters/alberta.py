"""Alberta sources for the Premier (Danielle Smith).

- Government of Alberta travel and expense disclosure: one CSV for all of
  government (~126 MB), streamed and filtered to the premier's rows.
- Legislative Assembly: quarterly Member Expense Disclosure Reports (EDR)
  PDFs, linked from the member's page; only the summary page is read.
- Sole-source contracts CSV, filtered to Executive Council (the premier's
  department).
- Bill Status Report PDFs per session (sponsor is printed by surname).
- Elections Alberta leadership-contest contribution reports (XLSX),
  totalled; contributors are never kept.
- Ethics Commissioner public disclosure statement (PDF).
"""

from __future__ import annotations

import csv
import hashlib
import html as htmllib
import io
import re
import urllib.parse
from collections.abc import Iterator
from datetime import date
from decimal import Decimal
from typing import Any

from curate.core.politicians.adapters._common import (
    csv_rows,
    fiscal_year_of,
    has_text_layer,
    html_text,
    parse_date,
    pdf_pages,
    strip_tags,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money, squash


def _pages(body: bytes) -> list[str]:
    """Page texts of a PDF body; a non-PDF answer (an HTML error page
    served with 200) is a shape error, never 'no records'."""
    if not body.lstrip()[:5].startswith(b"%PDF"):
        raise SourceShapeError("expected a PDF, got " + repr(body[:40]))
    return pdf_pages(body)


_MDY = re.compile(r"(\d{1,2})/(\d{1,2})/(\d{4})")


def parse_mdy(text: str | None) -> date | None:
    """'11/21/2022' or '8/10/2026 12:00:00 AM' (month first, as Alberta's
    exports print it). None for blanks; ValueError otherwise."""
    if text is None or not str(text).strip():
        return None
    m = _MDY.match(str(text).strip())
    if not m:
        raise ValueError(f"not a M/D/Y date: {text!r}")
    return date(int(m[3]), int(m[1]), int(m[2]))


def check_unique_surname(ctx: AdapterContext, page: str, surname: str, given: str) -> None:
    """Sources that print a sponsor by surname only are usable only while
    the Assembly has exactly one member with that surname, and it is the
    person. Raise (source kept stale) the moment that stops being true."""
    text = html_text(page)
    found = {
        squash(m.group(2))
        for m in re.finditer(
            rf"\b{re.escape(surname)},\s+(Honourable\s+|Hon\.\s+|Mr\.\s+|Ms\.\s+|Mrs\.\s+|Dr\.\s+)?([A-Z][\w'-]+)",
            text,
        )
    }
    if found != {squash(given)}:
        raise SourceShapeError(
            f"members list shows {sorted(found) or 'no'} members named {surname}; expected only {given}"
        )


# ── Government of Alberta travel and expense disclosure ──

GOA_EXPENSES = "https://expenses.alberta.ca/files/goa_expenses.csv"
_RECEIPT_ID = re.compile(r"_(\d{5,})_")


def goa_expense_drafts(
    ctx: AdapterContext, rows: Iterator[dict[str, str]], *, sha: str | None
) -> list[Draft]:
    ministry = squash(str(ctx.param("ministry", "Executive Council")))
    since = parse_date(ctx.param("since"))
    out: list[Draft] = []
    for row in rows:
        if not ctx.matches(row.get("Name")) or squash(row.get("Ministry", "")) != ministry:
            continue
        receipt = (row.get("Receipt") or "").strip()
        if row.get("__extra__"):
            ctx.quarantine("row_has_extra_columns", receipt or row.get("DateIncurred", ""))
            continue
        key = "|".join(row.get(k, "") for k in ("Category", "Type", "DateIncurred", "Amount", "Description"))
        rid = _RECEIPT_ID.search(receipt)
        locator = f"receipt:{rid.group(1)}" if rid else "row:" + hashlib.sha256(key.encode()).hexdigest()[:20]
        try:
            when = parse_mdy(row.get("DateIncurred"))
            amount = money(row.get("Amount"))
        except ValueError:
            ctx.quarantine("bad_date_or_amount", locator)
            continue
        if since and when and when < since:
            continue
        category = (row.get("Category") or "").strip()
        kind = (row.get("Type") or "").strip()
        out.append(
            Draft(
                record_type="hospitality" if category.casefold() == "hospitality" else "travel",
                title=(row.get("Description") or "").strip() or f"{category}: {kind}",
                source_url=urllib.parse.quote(receipt, safe=":/") if receipt else GOA_EXPENSES,
                locator=locator,
                extraction="csv",
                event_date=when,
                fiscal_year=fiscal_year_of(when) if when else None,
                amount=amount,
                details={
                    "category": category,
                    "type": kind,
                    "position": row.get("Position"),
                    "ministry": row.get("Ministry"),
                    "dataset": GOA_EXPENSES,
                    "receipt": receipt or None,
                },
                sha256=sha,
                office=str(ctx.param("office", "premier")),
            )
        )
    out.sort(key=lambda d: (d.event_date or date.min, d.locator, str(d.amount)))
    return out


def goa_expenses(ctx: AdapterContext) -> list[Draft]:
    dl = ctx.http.download(str(ctx.param("url", GOA_EXPENSES)), archive_as=ctx.archive_key())
    try:
        with dl.path.open("r", encoding="utf-8-sig", errors="replace", newline="") as fh:
            reader = csv.DictReader(fh)
            if not reader.fieldnames or "Name" not in reader.fieldnames:
                raise SourceShapeError("goa_expenses.csv has no Name column")
            rows = (
                {
                    **{k.strip(): (v or "").strip() for k, v in r.items() if isinstance(k, str)},
                    "__extra__": "1" if None in r else "",
                }
                for r in reader
            )
            return goa_expense_drafts(ctx, rows, sha=dl.sha256)
    finally:
        dl.path.unlink(missing_ok=True)


# ── Legislative Assembly: Member Expense Disclosure Reports ──

_EDR = re.compile(
    r'href="(https://docs\.assembly\.ab\.ca/LADDAR_files/docs/edr/(\d{4})_(\d{4})Q([1-4])_(\d{2})_edr\.pdf)"'
)
_NUM = re.compile(r"\$?-?\d[\d,]*(?:\.\d+)?")
_PROCESSED = re.compile(r"For Expenses Processed\s+(.+?)\s*$", re.M)


def edr_links(page: str, since_fy_end: int) -> list[tuple[int, int, str]]:
    """(fiscal year end, quarter, url), the latest revision of each quarter."""
    best: dict[tuple[int, int], tuple[int, str]] = {}
    for url, _mid, fye, q, rev in _EDR.findall(page):
        k = (int(fye), int(q))
        if k[0] < since_fy_end:
            continue
        if k not in best or int(rev) > best[k][0]:
            best[k] = (int(rev), url)
    return [(fye, q, url) for (fye, q), (_rev, url) in sorted(best.items())]


def first_page_text(body: bytes) -> str:
    from pypdf import PdfReader

    if not body.startswith(b"%PDF"):
        raise SourceShapeError("expected a PDF, got " + repr(body[:40]))
    reader = PdfReader(io.BytesIO(body))
    if not reader.pages:
        return ""
    try:
        return reader.pages[0].extract_text(extraction_mode="layout") or ""
    except Exception:  # pypdf raises assorted errors on odd layouts
        return reader.pages[0].extract_text() or ""


def parse_edr_summary(text: str) -> list[tuple[str, dict[str, Decimal | None]]]:
    """Dollar lines of the summary page as (label, {budget, quarter,
    to_date}); columns assigned by the header's word positions."""
    lines = text.splitlines()
    header = next((ln for ln in lines if "Budget" in ln and "Quarter" in ln and "Date" in ln), None)
    if header is None:
        raise SourceShapeError("EDR summary has no Budget / Quarter / Date header")
    cols = {
        "budget": header.index("Budget") + len("Budget"),
        "quarter": header.index("Quarter") + len("Quarter"),
        "to_date": header.index("Date") + len("Date"),
    }
    floor = header.index("Budget") - 12
    out: list[tuple[str, dict[str, Decimal | None]]] = []
    for ln in lines:
        if ln.strip().startswith("Non-Financial Reporting"):
            break
        if " - $" not in ln:
            continue
        label = ln[: ln.index(" - $")].strip()
        values: dict[str, Decimal | None] = {}
        for m in _NUM.finditer(ln):
            if m.start() < floor:
                continue
            col = min(cols, key=lambda c: abs(cols[c] - m.end()))
            values[col] = money(m.group(0))
        out.append((" ".join(label.split()), values))
    return out


def edr_quarterly(ctx: AdapterContext) -> list[Draft]:
    page = ctx.http.get(str(ctx.param("member_url"))).text()
    links = edr_links(page, int(ctx.param("since_fy_end")))
    if not links:
        raise SourceShapeError("member page links no expense disclosure reports")
    out: list[Draft] = []
    for fye, q, url in links:
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        text = first_page_text(got.body)
        if len(text.strip()) < 50:
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        title_line = next((ln for ln in text.splitlines() if ln.strip()[:3].isdigit() and " - " in ln), "")
        if not ctx.matches(title_line.rsplit(" - ", 1)[-1]):
            ctx.quarantine("report_names_someone_else", url)
            continue
        fy = f"{fye - 1}-{str(fye)[2:]}"
        start = date(fye - 1 if q < 4 else fye, {1: 4, 2: 7, 3: 10, 4: 1}[q], 1)
        end_month = start.month + 2
        end = date(start.year, end_month, {6: 30, 9: 30, 12: 31, 3: 31}[end_month])
        try:
            items = parse_edr_summary(text)
        except SourceShapeError:
            # Reports before mid-2025 print no column header, so a lone
            # figure cannot be told apart as budget, quarter or to-date.
            ctx.quarantine("summary_without_column_header", url)
            continue
        except ValueError:
            ctx.quarantine("bad_amount", url)
            continue
        for label, v in items:
            amount = v.get("quarter")
            if amount is None:
                continue
            out.append(
                Draft(
                    record_type="mla_expense",
                    title=f"{label} ({fy} Q{q})",
                    source_url=url,
                    locator=f"{fye}Q{q}:{label}",
                    extraction="pdf_text",
                    period_start=start,
                    period_end=end,
                    fiscal_year=fy,
                    amount=amount,
                    details={
                        "reimbursed_fiscal_year_to_date": v.get("to_date"),
                        "annual_budget": v.get("budget"),
                        "note": (
                            "Reported in the quarter the expense was reimbursed, not necessarily incurred."
                        ),
                    },
                    sha256=got.sha256,
                    office="member",
                )
            )
    return out


# ── Sole-source contracts (Executive Council) ──

SOLE_SOURCE = "https://sole-source.dataservices.alberta.ca/SoleSourceDataService.svc/file.exportcsv"


def sole_source_drafts(
    ctx: AdapterContext, rows: Iterator[dict[str, str]], *, sha: str | None
) -> list[Draft]:
    dept = squash(str(ctx.param("department", "Executive Council")))
    since = parse_date(ctx.param("since"))
    label = str(ctx.param("label", "Executive Council"))
    out: list[Draft] = []
    for row in rows:
        if squash(row.get("department", "")) != dept:
            continue
        number = (row.get("contractNumber") or "").strip()
        try:
            start = parse_mdy(row.get("startDate"))
            end = parse_mdy(row.get("endDate"))
            amount = money(row.get("contractAmount"))
        except ValueError:
            ctx.quarantine("bad_date_or_amount", number)
            continue
        if since and (start is None or start < since):
            continue
        out.append(
            Draft(
                record_type="contract",
                title=(row.get("contractServices") or "Sole-source contract").strip(),
                source_url=SOLE_SOURCE,
                locator=number
                or "row:" + hashlib.sha256(repr(sorted(row.items())).encode()).hexdigest()[:20],
                extraction="csv",
                event_date=start,
                period_start=start,
                period_end=end,
                fiscal_year=row.get("fiscalYear") or None,
                amount=amount,
                counterparty=(row.get("vendor") or "").strip() or None,
                details={
                    "buying_department": label,
                    "contract_number": number,
                    "permitted_situation": row.get("permittedSituations"),
                    "procurement": "sole source",
                    "note": "Department contract, not personal spending.",
                },
                sha256=sha,
                office=None,
            )
        )
    out.sort(key=lambda d: (d.event_date or date.min, d.locator))
    return out


def sole_source(ctx: AdapterContext) -> list[Draft]:
    got = ctx.http.get(str(ctx.param("url", SOLE_SOURCE)), archive_as=ctx.archive_key())
    text = got.text()
    if not text.lstrip("\ufeff").startswith('"department"'):
        raise SourceShapeError("sole-source export does not start with the department column")
    return sole_source_drafts(ctx, csv_rows(text), sha=got.sha256)


# ── Bill Status Report (bills sponsored) ──

_BILL_HEAD = re.compile(r"^\s*Bill\s+(\S+)\s+—\s+(.*)$")
_STAGE = re.compile(
    r"^\s*(First Reading|Second Reading|Committee of the Whole|Third Reading|Royal Assent)\s+—"
)
_STAGE_DATE = re.compile(r"\(([A-Z][a-z]{2,4}\.? \d{1,2}, \d{4})")


def parse_bill_status(text: str) -> list[dict[str, Any]]:
    bills: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for ln in text.splitlines():
        head = _BILL_HEAD.match(ln)
        if head:
            cur = {"number": head.group(1).rstrip("*"), "header": head.group(2).strip(), "stages": {}}
            bills.append(cur)
            continue
        if cur is None or not ln.strip():
            continue
        stage = _STAGE.match(ln)
        if stage:
            cur["last_stage"] = stage.group(1)
            cur["stages"][stage.group(1)] = " ".join(ln.split())
        elif not cur["stages"]:
            cur["header"] += " " + ln.strip()  # wrapped title
        elif "last_stage" in cur:
            cur["stages"][cur["last_stage"]] += " " + " ".join(ln.split())
    for b in bills:
        m = re.match(r"(.*)\(([^()]+)\)\s*$", b["header"])
        b["title"], b["sponsor"] = (m.group(1).strip(), m.group(2).strip()) if m else (b["header"], "")
        b["title"] = re.sub(r"\s*\(\$\)\s*$", "", b["title"])
    return bills


def bill_status(ctx: AdapterContext) -> list[Draft]:
    check_unique_surname(
        ctx,
        ctx.http.get(str(ctx.param("members_url"))).text(),
        str(ctx.param("surname")),
        str(ctx.param("given_name")),
    )
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        url = f"https://www.assembly.ab.ca/LAO/Bills/bsr{session}.pdf"
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        if not has_text_layer(pages):
            raise SourceShapeError(f"{url}: no text layer")
        for b in parse_bill_status("\n".join(pages)):
            if not ctx.matches(b["sponsor"]):
                continue
            first = b["stages"].get("First Reading", "")
            d = _STAGE_DATE.search(first)
            try:
                intro = parse_date(d.group(1)) if d else None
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
                    counterparty=f"31st Legislature, session {session.split('-')[-1]}"
                    if session.startswith("31")
                    else session,
                    details={
                        "stages": b["stages"],
                        "royal_assent": "Royal Assent" in b["stages"],
                        "bill_type": "government"
                        if b["number"].isdigit() and int(b["number"]) <= 200
                        else "other",
                    },
                    sha256=got.sha256,
                )
            )
    return out


# ── Elections Alberta: leadership contest contributions (totals only) ──

EF_PUBLIC = "https://efpublic.elections.ab.ca/"
_LC_ROW = re.compile(r'<TD class="ListCell\w*" VALIGN=TOP>(.*?)<BR>', re.S | re.I)
_LC_XLS = re.compile(r"fnShowOFSContributionsXLS\((\d+),\s*(\d+),\s*(\d+)\)")
_VOTE = re.compile(r"The date of the Leadership vote was ([A-Z][a-z]+ \d{1,2}, \d{4})")


def contest_reports(ctx: AdapterContext, page: str) -> list[tuple[int, int, int]]:
    """(account id, contest id, doc state) of the person's contribution
    spreadsheets on a contest page; the final report (state 2) when filed."""
    rows = re.split(r"<TR>", page, flags=re.I)
    for row in rows:
        cell = _LC_ROW.search(row)
        if not cell or not ctx.matches(strip_tags(cell.group(1))):
            continue
        found = sorted({(int(a), int(b), int(c)) for a, b, c in _LC_XLS.findall(row)})
        finals = [f for f in found if f[2] == 2]
        return finals or found[-1:]
    return []


def summarize_contributions_xlsx(body: bytes) -> dict[str, Any]:
    import openpyxl

    wb = openpyxl.load_workbook(io.BytesIO(body), read_only=True, data_only=True)
    rows = list(wb.worksheets[0].iter_rows(values_only=True))
    wb.close()
    head = next((i for i, r in enumerate(rows) if r and str(r[0] or "").strip() == "Contributor"), None)
    if head is None:
        raise SourceShapeError("contributions spreadsheet has no Contributor header")
    out: dict[str, Any] = {"named_contributors": 0, "cash": Decimal(0), "valued": Decimal(0)}
    for r in rows[head + 1 :]:
        first = str(r[0] or "").strip()
        if first.endswith(":"):
            out[first.rstrip(":")] = money(r[-1])
            continue
        if first and isinstance(r[-1], (int, float)):
            out["named_contributors"] += 1
            out["cash"] += money(r[2]) or Decimal(0)
            out["valued"] += money(r[3]) or Decimal(0)
    out["title_lines"] = [str(r[0]) for r in rows[:head] if r and r[0]]
    return out


def leadership_contributions(ctx: AdapterContext) -> list[Draft]:
    out: list[Draft] = []
    for page_url in ctx.param("contest_pages", []):
        page = ctx.http.get(page_url).text()
        vote = _VOTE.search(html_text(page))
        vote_date = parse_date(vote.group(1)) if vote else None
        for acc, lc, state in contest_reports(ctx, page):
            url = f"{EF_PUBLIC}efOFSLCReportXLS.cfm?DOCSTATE={state}&ACCOUNTID={acc}&LCID={lc}"
            got = ctx.http.get(url, archive_as=ctx.archive_key())
            if not got.body.startswith(b"PK"):
                raise SourceShapeError(f"{url}: not a spreadsheet")
            s = summarize_contributions_xlsx(got.body)
            grand = s.get("Grand Total")
            header = " / ".join(s["title_lines"][:3])
            out.append(
                Draft(
                    record_type="contributions_summary",
                    title=f"Leadership contest contributions ({'final' if state == 2 else 'as submitted'}): "
                    + header.title(),
                    source_url=url,
                    locator=f"LC{lc}:ACC{acc}:STATE{state}",
                    extraction="xlsx",
                    event_date=vote_date,
                    period_end=vote_date,
                    amount=grand,
                    is_cumulative=False,
                    counterparty="all contributors",
                    details={
                        "contributions_over_250_total": s.get("Contributions over $250.00"),
                        "contributions_250_and_under_total": s.get("Contributions $250.00 and under"),
                        "contributors_over_250_count": s["named_contributors"],
                        "cash_over_250": s["cash"],
                        "valued_over_250": s["valued"],
                        "contest_page": page_url,
                        "note": (
                            "Totals only; Elections Alberta's list names contributors over $250,"
                            " not kept here."
                        ),
                    },
                    sha256=got.sha256,
                    office=None,
                )
            )
    return out


# ── Ethics Commissioner: public disclosure statement ──

_ANCHOR = re.compile(r'<a\s+href="([^"]+\.pdf)"[^>]*>(.*?)</a>', re.S | re.I)
_AS_AT = re.compile(r"As at\s+([A-Z][a-z]+ \d{1,2},\s*\d{4})")


def ethics_statements(ctx: AdapterContext) -> list[Draft]:
    index = str(ctx.param("index_url"))
    page = ctx.http.get(index).text()
    links = [
        (urllib.parse.urljoin(index, htmllib.unescape(h)), strip_tags(t)) for h, t in _ANCHOR.findall(page)
    ]
    if not links:
        raise SourceShapeError("disclosure index links no PDFs")
    out: list[Draft] = []
    for url, text in links:
        if not ctx.matches(text):
            continue
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = _pages(got.body)
        body = " ".join(" ".join(p.split()) for p in pages)
        m = _AS_AT.search(body)
        as_at = parse_date(m.group(1)) if m else None
        out.append(
            Draft(
                record_type="disclosure_statement",
                title=f"Member's public disclosure statement (as at {as_at.isoformat()})" if as_at else text,
                source_url=url,
                locator=url.rsplit("/media/", 1)[-1],
                extraction="pdf_text",
                event_date=as_at,
                details={
                    "text": body[:4000] if has_text_layer(pages) else None,
                    "note": "Lists assets, liabilities and interests without amounts (as the Act requires).",
                },
                sha256=got.sha256,
            )
        )
    return out
