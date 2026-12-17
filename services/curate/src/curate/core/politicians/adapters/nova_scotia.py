"""Nova Scotia sources for the Premier (Tim Houston).

- Executive Council Office expense reporting: an Atom feed lists one
  PDF per minister, portfolio and fiscal year; each PDF page is one
  event (trip) with its costs. The Premier files one per portfolio
  (Office of the Premier, Intergovernmental Affairs, Trade, Energy).
- House of Assembly monthly MLA expense reports (SAP HTML export):
  line items per member cost centre.
- House of Assembly bills: government bills whose page says
  "Introduced by" the person.

nslegislature.ca sits behind an F5 challenge that answers roughly one
request in three with a ~1 KB JavaScript page; `_leg_get` retries it.
"""

from __future__ import annotations

import hashlib
import html as htmllib
import re
import time
import xml.etree.ElementTree as ET
from datetime import date
from typing import Any

from curate.clients.http import Fetched
from curate.core.politicians.adapters._common import (
    MONTHS,
    has_text_layer,
    parse_date,
    pdf_pages,
    strip_tags,
)
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money, squash

ATOM = "{http://www.w3.org/2005/Atom}"
EXPENSE_FEED = "https://notices.novascotia.ca/feeds/expense-reporting.atom"
NSLEG = "https://nslegislature.ca"


def _h(*parts: Any, n: int = 12) -> str:
    return hashlib.sha256("\x1f".join(str(p) for p in parts).encode()).hexdigest()[:n]


def _leg_get(ctx: AdapterContext, url: str, *, archive: bool = False) -> Fetched:
    """GET from nslegislature.ca, retrying the F5 'TSPD' challenge page."""
    tries = int(ctx.param("challenge_retries", 8))
    pause = float(ctx.param("challenge_pause_s", 2))
    for attempt in range(tries):
        got = ctx.http.get(url, archive_as=ctx.archive_key() if archive else None)
        if len(got.body) > 5000 and b"/TSPD/" not in got.body[:5000]:
            return got
        if pause:
            time.sleep(min(pause * (attempt + 1), 20))
    raise ChallengeError(f"{url}: bot-challenge page on {tries} tries")


class ChallengeError(SourceShapeError):
    """nslegislature.ca kept answering with its JavaScript challenge."""


# ── Executive Council Office expense reports (Atom + PDF) ──

_LABELS = {
    "Air Destination": "air_fare",  # older reports put the fare on this line
    "Air Fare Including All Taxes": "air_fare",
    "Name of Hotel & Location": "hotel",
    "Hotel Rate Per Night x Number of Nights": "hotel",
    "Hotel Incidentials": "hotel_incidentals",
    "Business Meal(s)": "business_meals",
    "Mileage Rate": "mileage",
    "Parking Rate": "parking",
    "Taxi Rate": "taxi",
    "Other Miscellaneous Expenditures": "other",
    "Car Rental": "car_rental",
    "Per Diem": "per_diem",
}
_AMOUNT_END = re.compile(r"\$\s*([\d,]+\.\d{2})\s*$")


def _event_dates(text: str, fy_start: int | None = None) -> tuple[date | None, date | None]:
    """'April 5-10, 2025' / 'May 16, 2025' / 'March 30 - April 2, 2025' /
    'May 6, 2022 - May 20, 2022' / 'December 30, 2022 - January 2, 2023'.
    A day takes the next year written after it. With no year written
    ('January 31-February 3'), the report's fiscal year decides it."""
    s = " ".join(text.replace("\u2013", "-").split())
    tokens = re.findall(r"[A-Za-z]+|\d{4}|\d{1,2}", s)
    if tokens and fy_start is not None and not any(re.fullmatch(r"\d{4}", t) for t in tokens):
        first = next((MONTHS[t.lower()] for t in tokens if t.lower() in MONTHS), None)
        if first is not None:
            tokens.append(str(fy_start if first >= 4 else fy_start + 1))
    if not tokens or not re.fullmatch(r"\d{4}", tokens[-1]):
        raise ValueError(f"no year in {text!r}")
    pending: list[tuple[int, int]] = []
    days: list[date] = []
    month = None
    for tok in tokens:
        if tok.isdigit() and len(tok) == 4:
            days.extend(date(int(tok), m, d) for m, d in pending)
            pending = []
        elif tok.isdigit():
            if month is None:
                raise ValueError(f"no month in {text!r}")
            pending.append((month, int(tok)))
        elif tok.lower() in MONTHS:
            month = MONTHS[tok.lower()]
    if not days:
        raise ValueError(f"no day in {text!r}")
    return days[0], days[-1]


def _events(page: str) -> list[dict[str, Any]]:
    """Events on one PDF page: each starts at a line holding 'Name of
    Event' (dates to its left, sometimes wrapped onto the next line) and
    ends at its total ('TOTAL PER EVENT', 'TOTAL MILEAGE EVENT', or a
    bare amount printed after the last cost line). An amount with no label beside it belongs
    to the last label seen (wrapped descriptions)."""
    events: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    last = "other"
    for line in page.splitlines():
        if "Name of Event" in line:
            left, _, right = line.partition("Name of Event")
            cur = {"dates": left.strip(), "name": right.strip(), "costs": {}}
            events.append(cur)
            last = "other"
            continue
        if cur is None or not line.strip():
            continue
        wrapped = r"\s{0,20}(?:[A-Z][a-z]+\s+)?(?:\d{1,2},?\s*)?\d{4}\s*"
        if "location" not in cur and re.fullmatch(wrapped, line):
            cur["dates"] += " " + line.strip()  # "November 29-December" / "1, 2021"
            continue
        if re.search(r"\bTOTAL\b[A-Z ]*\bEVENT\b", line):  # TOTAL PER EVENT / TOTAL MILEAGE EVENT
            m = _AMOUNT_END.search(line)
            cur["total"] = m[1] if m else ("0.00" if re.search(r"\$\s*-\s*$", line) else None)
            cur = None
            continue
        for marker, field in (
            ("Location of Event", "location"),
            ("Name of Hotel & Location", "hotel_name"),
            ("Air Destination - (From-To-Return)", "air_route"),
        ):
            if marker in line:
                value = _AMOUNT_END.sub("", line.split(marker, 1)[1]).strip()
                cur[field] = value or cur.get(field)
        label = next((v for k, v in _LABELS.items() if k in line), None)
        if label:
            last = label
        m = _AMOUNT_END.search(line)
        route = cur.get("air_route") or ""
        if not label and not m and route.endswith("-") and "Location of Event" not in line:
            cur["air_route"] = route + line.strip()  # 'Halifax-Montreal-' / 'Halifax'
            continue
        if m and label is None and cur.get("past_other") and re.fullmatch(r"\s*\$\s*[\d,]+\.\d{2}\s*", line):
            # Some reports print the event total with no 'TOTAL' label: a
            # bare amount after the last cost line ('Other Miscellaneous').
            cur["total"] = m[1]
            cur["total_unlabelled"] = True
            cur = None
            continue
        if label == "other":
            cur["past_other"] = True
        if m:
            prev = money(cur["costs"].get(last)) or 0
            cur["costs"][last] = str(prev + (money(m[1]) or 0))
    return events


def eco_expense_reports(ctx: AdapterContext) -> list[Draft]:
    """Every event in every expense report PDF filed under the person's
    name (all portfolios), fiscal years in the feed."""
    got = ctx.http.get(str(ctx.param("feed", EXPENSE_FEED)))
    try:
        root = ET.fromstring(got.body)
    except ET.ParseError as exc:
        raise SourceShapeError(f"expense feed did not parse: {exc}") from exc
    entries = []
    for e in root.iter(f"{ATOM}entry"):
        title = (e.findtext(f"{ATOM}title") or "").strip()
        m = re.match(r"(\d{4})-(\d{4}) Expenses:\s*(.+)$", title)
        if not m or not ctx.matches(m[3]):
            continue
        link = next(
            (x.get("href") for x in e.findall(f"{ATOM}link") if x.get("rel") == "enclosure"),
            None,
        )
        portfolio = (e.findtext(f"{ATOM}summary") or "").split("|")[0].strip()
        if link:
            entries.append((int(m[1]), portfolio, str(link)))
    if not entries and len(list(root.iter(f"{ATOM}entry"))) == 0:
        raise SourceShapeError("expense feed has no entries")
    out: list[Draft] = []
    for fy_start, portfolio, url in sorted(entries):
        pdf = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = pdf_pages(pdf.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        fy = f"{fy_start}-{str(fy_start + 1)[2:]}"
        for page in pages:
            for ev in _events(page):
                if "(NIL)" in ev["dates"].upper() or not (ev["name"] or ev["costs"] or ev.get("total")):
                    continue  # a month with no expenses (stated "NIL", or a blank form)
                key = f"{fy}:{portfolio}:{ev['dates']}:" + _h(ev["name"], ev.get("location"), ev.get("total"))
                try:
                    start, end = _event_dates(ev["dates"], fy_start)
                    total = money(ev.get("total"))
                except ValueError as exc:
                    ctx.quarantine(f"unparseable:{str(exc)[:60]}", key)
                    continue
                if total is None:
                    ctx.quarantine("event_without_total", key)
                    continue
                out.append(
                    Draft(
                        record_type="travel",
                        title=ev["name"] or "Expense event",
                        source_url=url,
                        locator=key,
                        extraction="pdf_text",
                        event_date=start,
                        period_start=start,
                        period_end=end,
                        fiscal_year=fy,
                        amount=total,
                        location=ev.get("location"),
                        details={
                            "portfolio": portfolio,
                            "air_route": ev.get("air_route"),
                            "hotel_name": ev.get("hotel_name"),
                            "total_printed_without_label": ev.get("total_unlabelled"),
                            **ev["costs"],
                        },
                        sha256=pdf.sha256,
                        office=None,
                    )
                )
    return out


# ── House of Assembly monthly MLA expenses (SAP HTML export) ──

_MONTH_FILE = re.compile(
    r'href="(/sites/default/files/pdfs/login/public/([A-Z][a-z]{2})(\d{4})expenses\.htm)'
)
_ROW = re.compile(r"<tr>(.*?)</tr>", re.S)
_CELL = re.compile(r"<td[^>]*>(.*?)</td>", re.S)


def _cells(row: str) -> list[str]:
    return [" ".join(htmllib.unescape(strip_tags(c)).split()) for c in _CELL.findall(row)]


def house_mla_expenses(ctx: AdapterContext) -> list[Draft]:
    """Line items of the member's cost centres (`cost_centres`, e.g.
    'PicE' for Pictou East: Constituency, Living, Other Travel) in each
    monthly report since `since`. A month is kept only if one of those
    lines names the person exactly (payee or claimant), so a successor in
    the riding is never attributed to him."""
    since = parse_date(ctx.param("since"))
    centres = [str(c) for c in ctx.param("cost_centres", [])]
    if since is None or not centres:
        raise SourceShapeError("house_mla_expenses needs params.since and params.cost_centres")
    index = _leg_get(ctx, f"{NSLEG}/members/governance-and-accountability/expenses").text()
    months = []
    for path, mon, year in set(_MONTH_FILE.findall(index)):
        m = MONTHS.get(mon.lower())
        if m and date(int(year), m, 1) >= since.replace(day=1):
            months.append((date(int(year), m, 1), NSLEG + path))
    if not months:
        raise SourceShapeError("expenses page links no monthly report since " + str(since))
    names = [squash(n) for n in ctx.names]
    out: list[Draft] = []
    for month, url in sorted(months):
        got = _leg_get(ctx, url, archive=True)
        mine: list[tuple[str, str, list[str]]] = []  # (centre, subtotal, line)
        section: list[list[str]] = []
        for cells in (_cells(r) for r in _ROW.findall(got.text())):
            if not cells:
                continue
            if cells[0].startswith("*"):
                centre = cells[0].lstrip("* ").strip().split(" ", 1)[-1]  # "PicE - Constituency"
                if any(centre.startswith(f"{c} -") for c in centres):
                    total = cells[3] if len(cells) > 3 else ""
                    mine.extend((centre, total, line) for line in section)
                section = []
            elif cells[0] != "Cost Elem." and len(cells) >= 10:
                section.append(cells)
        if not mine:
            continue
        if not any(_names_him(line, names) for _c, _t, line in mine):
            ctx.quarantine("month_without_member_name", f"{month:%Y-%m}")
            continue
        for item in mine:
            line = _mla_line(ctx, url, got.sha256, month, *item)
            if line is not None:
                out.append(line)
    return out


def _names_him(c: list[str], names: list[str]) -> bool:
    payee, claimant = squash(c[4]), squash(c[8])
    return claimant in names or any(payee == n or payee.startswith((n + ",", n + " ")) for n in names)


def _dmy(text: str) -> date:
    m = re.fullmatch(r"(\d{2})\.(\d{2})\.(\d{4})", text.strip())
    if not m:
        raise ValueError(f"not DD.MM.YYYY: {text!r}")
    return date(int(m[3]), int(m[2]), int(m[1]))


def _mla_line(
    ctx: AdapterContext, url: str, sha: str, month: date, centre: str, total: str, c: list[str]
) -> Draft | None:
    elem, elem_name, _qty, _pum, payee, amount_raw, posted, year, claimant, header = c[:10]
    key = f"{month:%Y-%m}:{centre}:" + _h(elem, payee, amount_raw, posted, claimant, header)
    try:
        # SAP writes credits (accrual reversals) with a trailing minus.
        neg = amount_raw.endswith("-")
        amount = money(amount_raw.rstrip("-"))
        if neg and amount is not None:
            amount = -amount
        when = _dmy(posted)
    except ValueError:
        ctx.quarantine("bad_amount_or_date", key)
        return None
    return Draft(
        record_type="mla_expense_line",
        title=f"{elem_name}: {payee}" if payee else elem_name,
        source_url=url,
        locator=key,
        extraction="html",
        event_date=when,
        period_start=month,
        amount=amount,
        counterparty=claimant or None,
        details={
            "cost_centre": centre,
            "cost_element": elem,
            "document_header": header,
            "sap_fiscal_year": year,
            "cost_centre_month_total": total or None,
        },
        sha256=sha,
        office="member",
    )


# ── Bills (government bills only) ──

_BILL_ROW = re.compile(
    r'<a href="(/legislative-business/bills-statutes/bills/(assembly-\d+-session-\d+)/bill-(\d+))">'
    r"(.*?)</a><br>\s*([^<]+?)\s*</td>",
    re.S,
)


def house_bills(ctx: AdapterContext) -> list[Draft]:
    """Government bills of each session in `sessions` whose page says
    'Introduced by <name>' (the premier sponsors government bills only;
    private members' bills are not opened)."""
    kinds = {str(k) for k in ctx.param("bill_types", ["Government Bill"])}
    out: list[Draft] = []
    for session in ctx.param("sessions", []):
        listing = _leg_get(ctx, f"{NSLEG}/legislative-business/bills-statutes/bills/{session}").text()
        rows = _BILL_ROW.findall(listing)
        if not rows:
            raise SourceShapeError(f"bills {session}: no rows")
        for path, sess, num, title, kind in rows:
            if kind.strip() not in kinds:
                continue
            try:
                got = _leg_get(ctx, NSLEG + path)
            except ChallengeError:
                ctx.quarantine("bill_page_bot_challenge", path)
                continue
            text = strip_tags(re.sub(r"<(script|style)\b.*?</\1>", " ", got.text(), flags=re.S))
            by = re.search(r"Introduced by (.+?)\s*,", text)
            if not by:
                ctx.quarantine("no_sponsor_on_bill_page", path)
                continue
            if not ctx.matches(by[1]):
                continue
            first = re.search(r"First Reading ([A-Z][a-z]+ \d{1,2}, \d{4})", text)
            assent = re.search(r"Royal Assent ([A-Z][a-z]+ \d{1,2}, \d{4})", text)
            try:
                introduced = parse_date(first[1]) if first else None
                assented = parse_date(assent[1]) if assent else None
            except ValueError:
                ctx.quarantine("bad_date", path)
                continue
            out.append(
                Draft(
                    record_type="bill_sponsored",
                    title=f"Bill {num}: {strip_tags(title)}",
                    source_url=NSLEG + path,
                    locator=f"{sess}:{num}",
                    extraction="html",
                    event_date=introduced,
                    details={"bill_type": kind.strip(), "royal_assent": assented},
                    sha256=got.sha256,
                    office=None,
                )
            )
    return out
