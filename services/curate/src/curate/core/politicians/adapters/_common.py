"""Helpers shared by adapters: decoding CSV/XLSX/PDF/HTML bodies and
reading dates as provinces publish them. Pure functions over bytes, so
adapter tests run on fixture files without the network."""

from __future__ import annotations

import csv
import html as htmllib
import io
import re
from collections.abc import Iterator
from datetime import date, datetime
from typing import Any

_TAG = re.compile(r"<[^>]+>")
_SCRIPT = re.compile(r"<(script|style)\b.*?</\1>", re.S | re.I)
_WS = re.compile(r"\s+")

MONTHS = {
    m: i + 1
    for i, ms in enumerate(
        [
            ("january", "jan", "janvier", "janv"),
            ("february", "feb", "février", "fevrier", "févr", "fevr"),
            ("march", "mar", "mars"),
            ("april", "apr", "avril", "avr"),
            ("may", "mai"),
            ("june", "jun", "juin"),
            ("july", "jul", "juillet", "juil"),
            ("august", "aug", "août", "aout"),
            ("september", "sep", "sept", "septembre"),
            ("october", "oct", "octobre"),
            ("november", "nov", "novembre"),
            ("december", "dec", "décembre", "decembre", "déc"),
        ]
    )
    for m in ms
}


def html_text(body: str) -> str:
    """Visible text of an HTML page, whitespace collapsed."""
    t = _SCRIPT.sub(" ", body)
    t = _TAG.sub(" ", t)
    return _WS.sub(" ", htmllib.unescape(t)).strip()


def strip_tags(fragment: str) -> str:
    return _WS.sub(" ", htmllib.unescape(_TAG.sub(" ", fragment))).strip()


def csv_rows(text: str, *, delimiter: str = ",") -> Iterator[dict[str, str]]:
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    for row in reader:
        yield {(k or "").strip(): (v or "").strip() if isinstance(v, str) else "" for k, v in row.items()}


def xlsx_rows(
    body: bytes, *, sheet: str | int = 0, header_contains: str | None = None
) -> list[dict[str, Any]]:
    """Rows of one sheet as dicts. The header row is the first row (or the
    first row containing `header_contains`, for sheets with a title block)."""
    import openpyxl

    wb = openpyxl.load_workbook(io.BytesIO(body), read_only=True, data_only=True)
    ws = wb.worksheets[sheet] if isinstance(sheet, int) else wb[sheet]
    rows = list(ws.iter_rows(values_only=True))
    wb.close()
    start = 0
    if header_contains:
        for i, r in enumerate(rows):
            if any(header_contains.lower() in str(c or "").lower() for c in r):
                start = i
                break
    header = [str(c or "").strip() for c in rows[start]] if rows else []
    out = []
    for r in rows[start + 1 :]:
        if not any(c not in (None, "") for c in r):
            continue
        out.append({header[i] if i < len(header) else f"col{i}": v for i, v in enumerate(r)})
    return out


def pdf_pages(body: bytes) -> list[str]:
    """Text of each page (layout mode keeps table columns apart). A PDF
    with no text layer returns empty strings: callers must treat that as
    'needs OCR' (pending), never as 'no records'."""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(body))
    pages = []
    for page in reader.pages:
        try:
            pages.append(page.extract_text(extraction_mode="layout") or "")
        except Exception:  # pypdf raises assorted errors on odd layouts
            pages.append(page.extract_text() or "")
    return pages


def has_text_layer(pages: list[str]) -> bool:
    return sum(len(p.strip()) for p in pages) > 50


def parse_date(text: Any) -> date | None:
    """ISO, 'YYYY/MM/DD', 'DD/MM/YYYY' (only when unambiguous), 'Month D, YYYY',
    'D Month YYYY', French month names, Excel datetimes. None for blanks;
    ValueError for anything else (callers quarantine)."""
    if text is None:
        return None
    if isinstance(text, datetime):
        return text.date()
    if isinstance(text, date):
        return text
    s = _WS.sub(" ", str(text)).strip().rstrip(".")
    if not s:
        return None
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?", s)
    if m:
        return date(int(m[1]), int(m[2]), int(m[3]))
    m = re.fullmatch(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", s)
    if m:
        a, b, y = int(m[1]), int(m[2]), int(m[3])
        if a > 12:
            return date(y, b, a)
        if b > 12:
            return date(y, a, b)
        raise ValueError(f"ambiguous day/month: {text!r}")
    low = s.lower().replace(",", " ")
    low = _WS.sub(" ", low)
    m = re.fullmatch(r"([a-zéèûô]+)\.? (\d{1,2})(?:st|nd|rd|th)? (\d{4})", low)
    if m and m[1] in MONTHS:
        return date(int(m[3]), MONTHS[m[1]], int(m[2]))
    m = re.fullmatch(r"(\d{1,2})(?:er)? ([a-zéèûô]+)\.? (\d{4})", low)
    if m and m[2] in MONTHS:
        return date(int(m[3]), MONTHS[m[2]], int(m[1]))
    m = re.fullmatch(r"(\d{1,2})-([a-z]{3})-(\d{2,4})", low)
    if m and m[2] in MONTHS:
        y = int(m[3])
        return date(y + 2000 if y < 100 else y, MONTHS[m[2]], int(m[1]))
    raise ValueError(f"not a date: {text!r}")


def fiscal_year_of(d: date, *, start_month: int = 4) -> str:
    """'2025-26' for a date in a fiscal year starting `start_month`."""
    y = d.year if d.month >= start_month else d.year - 1
    return f"{y}-{str(y + 1)[2:]}"
