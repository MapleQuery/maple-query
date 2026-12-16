"""Newfoundland and Labrador sources for Premier Tony Wakeham.

- Executive Council: ministerial expense claims, one PDF per minister per
  six-month period, linked from a period page (file names are not
  predictable, so links are scraped, never guessed).
- House of Assembly: Member Accountability and Disclosure Reports
  (detailed PDFs per allowance), listed on the member's expenses page,
  which is found through the Assembly's static members-expenses.js.
- Public Procurement Agency: semi-monthly contract award reports (PDF),
  filtered to Executive Council.
- House of Assembly: bills of the current session (sponsor printed on
  each bill page).
- Elections NL: 2025 general election candidate statement and the list of
  contributions over $100, aggregated (contributors are never kept).
"""

from __future__ import annotations

import html as htmllib
import re
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any
from urllib.parse import urljoin

from curate.clients.http import BROWSER_UA
from curate.core.politicians.adapters._common import (
    fiscal_year_of,
    has_text_layer,
    html_text,
    parse_date,
    pdf_pages,
    strip_tags,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money

BROWSER = {"User-Agent": BROWSER_UA}
_WS = re.compile(r"\s+")
_MONTH_YEAR = re.compile(r"([A-Za-z]+)\s+(\d{4})")


def _squash(text: Any) -> str:
    return _WS.sub(" ", str(text or "")).strip()


def _month_end(month: int, year: int) -> date:
    nxt = date(year + (month == 12), month % 12 + 1, 1)
    return date.fromordinal(nxt.toordinal() - 1)


# ── Executive Council ministerial expense claims ──

_PERIOD_LINK = re.compile(r'<a[^>]+href="([^"]*/exec/cabinet/expenseclaims/[^"]+)"[^>]*>(.*?)</a>', re.S)
_TR = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S)
_H3 = re.compile(r"<h3[^>]*>(.*?)</h3>", re.S)
_PDF = re.compile(r'href="([^"]+\.pdf)"', re.I)
_CLAIM = re.compile(
    r"^\s*(?P<ref>[A-Z0-9-]+)\s+(?P<txn>\d{2}-[A-Z]{3}-\d{4})\s+(?P<purpose>\S.*?)\s{2,}"
    r"(?P<paid>\d{2}-[A-Z]{3}-\d{4})\s+(?P<amount>\(?-?\$[\d,]+\.\d{2}\)?)\s*$"
)
_TOTAL = re.compile(r"^\s*Total\s+(\(?-?\$[\d,]+\.\d{2}\)?)\s*$", re.M)
_NAME = re.compile(r"^\s*Name\s{2,}(.+?)\s*$", re.M)
_DETAIL_REF = re.compile(r"Reference ID\s+(\S+)")
_CATEGORY = re.compile(
    r"^\s*(Accommodations|Meals & Incidentals|Travel|Other|Hospitality|Registration)\s+(\$[\d,]+\.\d{2})\s*$"
)


def _period_bounds(label: str) -> tuple[date, date] | None:
    found = _MONTH_YEAR.findall(htmllib.unescape(label))
    if len(found) < 2:
        return None
    try:
        start = parse_date(f"{found[0][0]} 1 {found[0][1]}")
        last = parse_date(f"{found[-1][0]} 1 {found[-1][1]}")
    except ValueError:
        return None
    assert start is not None and last is not None
    return start, _month_end(last.month, last.year)


def _claim_categories(pages: list[str]) -> dict[str, dict[str, str]]:
    """Per reference id, the category totals printed on its detail page."""
    out: dict[str, dict[str, str]] = {}
    for page in pages:
        for block in page.split("Travel Claim Details")[1:]:
            ref = _DETAIL_REF.search(block)
            if not ref:
                continue
            cats: dict[str, str] = {}
            for line in block.split("Expense Type")[0].splitlines():
                m = _CATEGORY.match(line)
                if m:
                    cats[m.group(1)] = m.group(2)
            if cats:
                out.setdefault(ref.group(1), cats)
    return out


def executive_expense_claims(ctx: AdapterContext) -> list[Draft]:
    """One record per claim in each period ending on or after `since`."""
    index = str(ctx.param("index_url"))
    since = parse_date(ctx.param("since"))
    page = ctx.http.get(index, headers=BROWSER).text()
    periods = []
    for href, label in _PERIOD_LINK.findall(page):
        bounds = _period_bounds(strip_tags(label))
        if bounds and (since is None or bounds[1] >= since):
            periods.append((bounds, href, strip_tags(label)))
    if not _PERIOD_LINK.search(page):
        raise SourceShapeError("expense claims index links no periods")
    out: list[Draft] = []
    for _bounds, href, label in sorted(periods):
        body = ctx.http.get(href, headers=BROWSER).text()
        pdf_url = None
        for row in _TR.findall(body):
            h3 = _H3.search(row)
            pdf = _PDF.search(row)
            if h3 and pdf and ctx.matches(strip_tags(h3.group(1))):
                pdf_url = urljoin(href, htmllib.unescape(pdf.group(1)))
                break
        if pdf_url is None:
            ctx.notes.append(f"no report for the person in period {label}")
            continue
        got = ctx.http.get(pdf_url, headers=BROWSER, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", pdf_url)
            continue
        name = _NAME.search(pages[0])
        if not name or not ctx.matches(name.group(1)):
            raise SourceShapeError(f"{pdf_url}: report is not named for the person")
        summary = pages[0].split("Travel Claim Details")[0]
        cats = _claim_categories(pages)
        claimed = Decimal(0)
        n = 0
        for line in summary.splitlines():
            m = _CLAIM.match(line)
            if not m:
                continue
            loc = f"{m['ref']}|{m['txn']}|{m['amount']}"
            try:
                txn, paid = parse_date(m["txn"]), parse_date(m["paid"])
                amount = money(m["amount"])
            except ValueError:
                ctx.quarantine("bad_date_or_amount", loc)
                continue
            claimed += amount or Decimal(0)
            n += 1
            out.append(
                Draft(
                    record_type="expense_claim",
                    title=_squash(m["purpose"]),
                    source_url=pdf_url,
                    locator=loc,
                    extraction="pdf_text",
                    event_date=txn,
                    fiscal_year=fiscal_year_of(txn) if txn else None,
                    amount=amount,
                    details={
                        "reference_id": m["ref"],
                        "payment_date": paid.isoformat() if paid else None,
                        "reporting_period": label,
                        "categories": cats.get(m["ref"]),
                    },
                    sha256=got.sha256,
                    office="premier",
                )
            )
        total = _TOTAL.search(summary)
        if total and n and money(total.group(1)) != claimed:
            ctx.quarantine("claims_do_not_add_up_to_report_total", f"{pdf_url} {claimed} vs {total.group(1)}")
    return out


# ── House of Assembly member expenses ──

_JS_MEMBER = re.compile(r"""name:\s*'<a href="([^"]+)">([^<]+)</a>'""")
_REPORT = re.compile(r'href="(Reports/[^"]+?Det[^"]*\.pdf)"', re.I)
_REPORT_DIR = re.compile(r"Reports/Apr(\d{4})-(Mar|Sept?)(\d{4})/", re.I)
_SECTION = re.compile(r"Member Accountability and Disclosure Report\s*\n\s*(.+?)\s*\n", re.S)
_RANGE = re.compile(r"(\d{2}-[A-Za-z]{3}-\d{2})\s+to\s+(\d{2}-[A-Za-z]{3}-\d{2})")
_HOA_ROW = re.compile(
    r"^\s*(?P<date>\d{2}-[A-Za-z]{3}-\d{2})\s+(?P<doc>\S+)\s+(?P<mid>.*?)\s+(?P<amount>\(?-?[\d,]+\.\d{2}\)?)\s*$"
)
HOA = "https://www.assembly.nl.ca"


def _report_choice(paths: list[str]) -> dict[str, str]:
    """Per fiscal year, the annual (Apr-Mar) detailed report when it exists,
    else the half-year (Apr-Sept) one: the annual report contains it."""
    best: dict[str, tuple[int, str]] = {}
    for p in paths:
        m = _REPORT_DIR.search(p)
        if not m:
            continue
        fy = f"{m.group(1)}-{str(int(m.group(1)) + 1)[2:]}"
        rank = 2 if m.group(2).lower() == "mar" else 1
        if fy not in best or rank > best[fy][0]:
            best[fy] = (rank, p)
    return {fy: p for fy, (_, p) in best.items()}


def _hoa_rows(ctx: AdapterContext, pages: list[str], fy: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in pages:
        sec = _SECTION.search(page)
        section = _squash(sec.group(1)) if sec else "Unknown allowance"
        named = any(ctx.matches(_squash(line).removesuffix(", MHA")) for line in page.splitlines()[:12])
        if not named and "MHA" in page[:1500]:
            raise SourceShapeError("detailed report names a different member")
        current: dict[str, Any] | None = None
        det_pos = -1
        for line in page.splitlines():
            m = _HOA_ROW.match(line)
            if m:
                split = re.split(r"\s{2,}", m["mid"].strip(), maxsplit=1)
                details = split[1] if len(split) > 1 else ""
                det_pos = line.find(details, m.start("mid")) if details else -1
                current = {
                    "section": section,
                    "date": m["date"],
                    "doc": m["doc"],
                    "vendor": split[0],
                    "details": details,
                    "amount": m["amount"],
                }
                rows.append(current)
                continue
            if "Period Activity" in line or "End of Report" in line:
                current = None
                continue
            if current is None or not line.strip():
                continue
            # A wrapped row: chunks left of the details column continue the
            # vendor name, the rest continue the details.
            for chunk in re.finditer(r"\S+(?: \S+)*", line):
                if det_pos > 0 and chunk.start() < det_pos - 2:
                    current["vendor"] = f"{current['vendor']} {chunk.group(0)}"
                else:
                    current["details"] = f"{current['details']} {chunk.group(0)}".strip()
    return rows


def house_member_expenses(ctx: AdapterContext) -> list[Draft]:
    """Each transaction of the detailed reports for fiscal years from
    `since_fy`, one record per line, labelled with its allowance."""
    js = ctx.http.get(f"{HOA}/js/members-expenses.js", headers=BROWSER).text()
    members = [(href, name) for href, name in _JS_MEMBER.findall(js) if ctx.matches(htmllib.unescape(name))]
    if not _JS_MEMBER.search(js):
        raise SourceShapeError("members-expenses.js lists no members")
    if len(members) != 1:
        raise SourceShapeError(f"expected one member page for the person, found {len(members)}")
    page_url = urljoin(f"{HOA}/Members/Members/", members[0][0])
    page = ctx.http.get(page_url, headers=BROWSER).text()
    since_fy = str(ctx.param("since_fy"))
    out: list[Draft] = []
    for fy, rel in sorted(_report_choice(_REPORT.findall(page)).items()):
        if fy < since_fy:
            continue
        url = urljoin(page_url, rel)
        got = ctx.http.get(url, headers=BROWSER, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        rng = _RANGE.search(pages[0])
        for r in _hoa_rows(ctx, pages, fy):
            loc = f"{fy}:{r['doc']}:{r['date']}:{r['amount']}"
            try:
                when = parse_date(r["date"])
                amount = money(r["amount"])
            except ValueError:
                ctx.quarantine("bad_date_or_amount", loc)
                continue
            section = r["section"]
            out.append(
                Draft(
                    record_type="member_expense",
                    title=f"{section}: {_squash(r['details']) or 'expense'}"[:500],
                    source_url=url,
                    locator=loc,
                    extraction="pdf_text",
                    event_date=when,
                    fiscal_year=fy,
                    amount=amount,
                    counterparty=_squash(r["vendor"]) or None,
                    details={
                        "allowance": section,
                        "source_document": r["doc"],
                        "report_period": " to ".join(rng.groups()) if rng else None,
                        "member_page": page_url,
                    },
                    sha256=got.sha256,
                    office="member",
                )
            )
    return out


# ── Public Procurement Agency contract awards ──

_AWARD_LINK = re.compile(r'<a[^>]+href="([^"]+Contract-Awards-Report[^"]*\.pdf)"[^>]*>(.*?)</a>', re.S | re.I)
_LABEL_DATES = re.compile(r"(\d{4}-\d{2}-\d{1,2})\s+To\s+(\d{4}-\d{2}-\d{1,2})", re.I)
_CLAUSE = re.compile(r"^\d+\(")
_PRICE = re.compile(r"\$\s*([\d,]+\.\d{2})\s+(\d{6,})\s+(\S+)")


def _us_or_dmy_date(raw: str) -> date | None:
    """Award dates are '26-Jan-26' or US-style '6/12/2026' (the report's
    own period line is MM/DD/YYYY)."""
    m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", raw)
    if m:
        return date(int(m[3]), int(m[1]), int(m[2]))
    return parse_date(raw)


def procurement_awards(ctx: AdapterContext) -> list[Draft]:
    """Contracts awarded by `public_body` (Executive Council, the premier's
    department) on or after `since`. A revised report replaces the
    original for the same period; scanned reports are counted, not read."""
    index = str(ctx.param("index_url"))
    body_name = str(ctx.param("public_body"))
    since = parse_date(ctx.param("since"))
    page = ctx.http.get(index, headers=BROWSER).text()
    links = _AWARD_LINK.findall(page)
    if not links:
        raise SourceShapeError("contract awards page links no reports")
    by_period: dict[tuple[str, str], tuple[bool, str]] = {}
    for href, label in links:
        text = strip_tags(label)
        m = _LABEL_DATES.search(text)
        if not m:
            ctx.quarantine("report_link_without_period", href)
            continue
        revised = "revised" in (text + href).lower()
        key = (m.group(1), m.group(2))
        if key not in by_period or (revised and not by_period[key][0]):
            by_period[key] = (revised, urljoin(index, htmllib.unescape(href)))
    found: dict[str, Draft] = {}
    for (p_start, p_end), (_, url) in sorted(by_period.items()):
        period_end = parse_date(p_end)
        if since and period_end and period_end < since:
            continue
        got = ctx.http.get(url, headers=BROWSER, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_report_not_read", url)
            continue
        text = "\n".join(pages)
        commodity = "Commodity" in text[:3000]
        for line in text.splitlines():
            if not line.startswith(body_name):
                continue
            pm = _PRICE.search(line)
            if not pm:
                ctx.quarantine("unparseable_award_row", f"{url} {line.strip()[:60]}")
                continue
            before = re.split(r"\s{2,}", line[: pm.start()].strip())
            need = 6 if commodity else 5
            if len(before) < need:
                ctx.quarantine("award_row_missing_columns", f"{url} {line.strip()[:60]}")
                continue
            prov, city, supplier = before[-1], before[-2], before[-3]
            # Description runs from after the procurement type (and the
            # exemption clause, when one is cited) to the commodity/supplier.
            first = 3 if len(before) > need and _CLAUSE.match(before[2]) else 2
            description = " ".join(before[first : -4 if commodity else -3]) or "Contract"
            try:
                awarded = _us_or_dmy_date(pm.group(3))
                value = money(pm.group(1))
            except ValueError:
                ctx.quarantine("bad_award_date_or_value", f"{url} {pm.group(2)}")
                continue
            contract_no = pm.group(2)
            found[contract_no] = Draft(
                record_type="contract",
                title=description,
                source_url=url,
                locator=contract_no,
                extraction="pdf_text",
                event_date=awarded,
                fiscal_year=fiscal_year_of(awarded) if awarded else None,
                amount=value,
                counterparty=supplier,
                location=f"{city}, {prov}",
                details={
                    "buying_department": body_name,
                    "contract_number": contract_no,
                    "procurement_type": before[1],
                    "exemption_clause": before[2] if first == 3 else None,
                    "reporting_period": f"{p_start} to {p_end}",
                    "commodity_type": before[-4] if commodity else None,
                    "note": (
                        "Department contract, not personal spending. "
                        "Open-call awards are posted on MERX, not here."
                    ),
                },
                sha256=got.sha256,
                office="premier",
            )
    return [found[k] for k in sorted(found)]


# ── House of Assembly bills ──

_BILL_ROW = re.compile(
    r"<tr[^>]*>\s*<td>\s*(\d+)\.\s*</td>\s*<td><a href=\"([^\"]+)\"[^>]*>(.*?)</a></td>(.*?)</tr>", re.S
)
_TD = re.compile(r"<td[^>]*>(.*?)</td>", re.S)
_SPONSOR = re.compile(
    r"Royal Assent\s*\.+\s*(?:THE\s+)?(?:HONOURABLE|HON\.)\s+(.+?)(?:,\s*K\.?C\.?)?\s+"
    r"(Premier|Minister|Government|Member|Leader|Parliamentary)\b"
)


def bills(ctx: AdapterContext) -> list[Draft]:
    """Bills of the sessions in `sessions` whose printed sponsor is the
    person. The sponsor appears only on each bill page."""
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        base = f"https://www.assembly.nl.ca/HouseBusiness/Bills/{session}/"
        idx = ctx.http.get(base, headers=BROWSER).text()
        rows = _BILL_ROW.findall(idx)
        if not rows and "bill" in idx.lower() and "<table" in idx.lower():
            raise SourceShapeError(f"{base}: bill table not in the expected shape")
        for number, href, title, rest in rows:
            url = urljoin(base, href)
            page = ctx.http.get(url, headers=BROWSER).text()
            text = html_text(re.sub(r"<!--.*?-->", " ", page, flags=re.S))
            m = _SPONSOR.search(text)
            if not m:
                ctx.quarantine("bill_without_sponsor_line", url)
                continue
            if not ctx.matches(m.group(1)):
                continue
            cells = [strip_tags(c) for c in _TD.findall(rest)]
            try:
                first = parse_date(cells[0]) if cells else None
            except ValueError:
                first = None
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {number}: {strip_tags(title)}",
                    source_url=url,
                    locator=f"{session}:{number}",
                    extraction="html",
                    event_date=first,
                    details={"sponsor_line": f"{m.group(1)} {m.group(2)}", "progress": cells},
                    office=None,
                )
            )
    return out


# ── Elections NL candidate returns ──

_GE_ROW = re.compile(r'<tr class="gnl-table__row">(.*?)</tr>', re.S)
_STATEMENT_LINE = re.compile(
    r"^\s*(Contributions|Transfers Received|Total Income|Total Expenses)\b(.*)$", re.M
)
_DONATION = re.compile(r"^\s*(\d+)?\s+(\S.*?)\s{2,}.*?\(.*?\)\s+([\d,]+\.\d{2})\s*$")


def _last_amount(rest: str) -> Decimal | None:
    toks = re.findall(r"\(?[\d,]+\.\d{2}\)?|(?<=\s)-(?=\s|$)", rest)
    if not toks:
        return None
    return money(toks[-1]) if toks[-1] != "-" else Decimal(0)


def candidate_contributions(ctx: AdapterContext) -> list[Draft]:
    """Totals from the person's candidate statement (revised column) and
    an aggregate of the over-$100 contribution list (count and sum,
    monetary and in-kind). Contributor names are never kept."""
    index = str(ctx.param("index_url"))
    page = ctx.http.get(index, headers=BROWSER).text()
    row = None
    for r in _GE_ROW.findall(page):
        cells = _TD.findall(r)
        if cells and ctx.matches(strip_tags(cells[0])):
            row = cells
            break
    if row is None:
        raise SourceShapeError("candidate reports page has no row for the person")
    links = [urljoin(index, htmllib.unescape(h)) for c in row for h in _PDF.findall(c)]
    district = strip_tags(row[2]) if len(row) > 2 else None
    statement_url = next((u for u in links if "greater" not in u.lower()), None)
    donations_url = next((u for u in links if "greater" in u.lower()), None)
    out: list[Draft] = []
    election: date | None = None
    label = "General election"
    if statement_url:
        got = ctx.http.get(statement_url, headers=BROWSER, archive_as=ctx.archive_key())
        text = "\n".join(pdf_pages(got.body))
        head = re.search(r"([A-Z][a-z]+ \d{1,2}, \d{4})\s+(General Election|By-Election)", text)
        if head:
            election = parse_date(head.group(1))
            label = f"{head.group(1)} {head.group(2)}"
        if district and district not in text:
            raise SourceShapeError(f"{statement_url}: statement does not name {district}")
        for name, rest in _STATEMENT_LINE.findall(text):
            try:
                amount = _last_amount(rest)
            except ValueError:
                ctx.quarantine("bad_statement_amount", name)
                continue
            if amount is None:
                continue
            out.append(
                Draft(
                    record_type="campaign_statement_line",
                    title=f"{label}: {name.lower()} (candidate statement, revised)",
                    source_url=statement_url,
                    locator=f"statement:{label}:{name}",
                    extraction="pdf_text",
                    event_date=election,
                    amount=amount,
                    is_cumulative=name.startswith("Total"),
                    location=district,
                    details={"line": name, "column": "Revised (after Chief Electoral Officer adjustments)"},
                    sha256=got.sha256,
                    office="member",
                )
            )
    if donations_url:
        got = ctx.http.get(donations_url, headers=BROWSER, archive_as=ctx.archive_key())
        text = "\n".join(pdf_pages(got.body))
        groups: dict[str, dict[str, Any]] = defaultdict(lambda: {"n": 0, "total": Decimal(0)})
        kind = "monetary"
        for line in text.splitlines():
            if "In Kind" in line:
                kind = "in-kind"
                continue
            if not any(ctx.matches(c) for c in re.findall(r"([A-Z][\w'-]+, [A-Z][\w'-]+) \(", line)):
                continue
            amt = re.search(r"([\d,]+\.\d{2})\s*$", line)
            if not amt:
                ctx.quarantine("donation_row_without_amount", kind)
                continue
            groups[kind]["n"] += 1
            groups[kind]["total"] += Decimal(amt.group(1).replace(",", ""))
        for kind, g in sorted(groups.items()):
            out.append(
                Draft(
                    record_type="contributions_summary",
                    title=f"{label}: {kind} contributions over $100 ({g['n']} contributions)",
                    source_url=donations_url,
                    locator=f"over100:{label}:{kind}",
                    extraction="pdf_text",
                    event_date=election,
                    amount=g["total"],
                    is_cumulative=True,
                    location=district,
                    details={
                        "contribution_count": g["n"],
                        "kind": kind,
                        "note": (
                            "Aggregate of the Elections NL list of contributions over $100; part of "
                            "the statement's contributions line. Contributors are not named."
                        ),
                    },
                    sha256=got.sha256,
                    office="member",
                )
            )
    return out
