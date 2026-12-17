"""Prince Edward Island sources for Premier Rob Lantz.

Every PEI government HTML page a script can reach (princeedwardisland.ca,
assembly.pe.ca, electionspei.ca) answers with a Radware bot challenge,
but static files under `/sites/.../files/` are served directly. The only
file about the premier himself at a stable path is the Conflict of
Interest Commissioner's annual public disclosure, so this module reads
those PDFs from the URLs listed in `files` (the index page that links
them is walled, so a new year's file is added to the TOML by hand).
"""

from __future__ import annotations

import re
from typing import Any

from curate.clients.http import BROWSER_UA
from curate.core.politicians.adapters._common import has_text_layer, parse_date, pdf_pages
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError

BROWSER = {"User-Agent": BROWSER_UA}
_NAME = re.compile(r"NAME OF MEMBER:\s*(.+?)\s*$", re.M)
_DATE = re.compile(r"DATE OF PUBLIC DISCLOSURE:\s*(.+?)\s*$", re.M)
_HEADINGS = (
    "INCOME (past 12 months)",
    "INCOME (next 12 months)",
    "ASSETS",
    "GIFTS AND PERSONAL BENEFITS",
    "LIABILITIES",
    "OFFICES AND DIRECTORSHIPS",
)
_WS = re.compile(r"\s+")


def member_sections(page: str) -> dict[str, str]:
    """The member's own headed sections from the disclosure page (the
    spouse and company pages are not kept)."""
    lines = page.splitlines()
    out: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines:
        stripped = line.strip()
        if stripped in _HEADINGS:
            current = stripped
            out[current] = []
            continue
        if current and stripped and not stripped.startswith(("NAME OF MEMBER", "DATE OF PUBLIC")):
            out[current].append(stripped)
    return {k: _WS.sub(" ", " ".join(v)).strip() for k, v in out.items()}


def coi_disclosures(ctx: AdapterContext) -> list[Draft]:
    """One record per annual public disclosure; a separate `gift` record
    when the gifts section is anything other than 'Nil'."""
    out: list[Draft] = []
    for url in ctx.param("files", []):
        got = ctx.http.get(str(url), headers=BROWSER, archive_as=ctx.archive_key())
        if not got.body.startswith(b"%PDF"):
            raise SourceShapeError(f"{url}: not a PDF (bot challenge?)")
        # The 2025 file spaces words with no-break spaces.
        pages = [p.replace("\u00a0", " ") for p in pdf_pages(got.body)]
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", str(url))
            continue
        text = "\n".join(pages)
        name = _NAME.search(text)
        if not name or not ctx.matches(name.group(1)):
            raise SourceShapeError(f"{url}: disclosure is not named for the person")
        stamp = _DATE.search(text)
        try:
            when = parse_date(stamp.group(1).title()) if stamp else None
        except ValueError:
            when = None
        if when is None:
            ctx.quarantine("no_disclosure_date", str(url))
            continue
        own_page = next((p for p in pages if "INCOME (past 12 months)" in p), "")
        sections = member_sections(own_page.split("SPOUSAL DISCLOSURE")[0])
        details: dict[str, Any] = {k.lower(): v for k, v in sections.items()}
        details["publisher_note"] = "Values are not disclosed under the Conflict of Interest Act."
        out.append(
            Draft(
                record_type="disclosure_statement",
                title=f"Public disclosure statement (Conflict of Interest Act), {when.isoformat()}",
                source_url=str(url),
                locator=f"disclosure:{when.isoformat()}",
                extraction="pdf_text",
                event_date=when,
                details=details,
                sha256=got.sha256,
                office=None,
            )
        )
        gifts = sections.get("GIFTS AND PERSONAL BENEFITS", "")
        if gifts and gifts.lower() not in ("nil", "none", "n/a"):
            out.append(
                Draft(
                    record_type="gift",
                    title=f"Gifts and personal benefits disclosed: {gifts}"[:500],
                    source_url=str(url),
                    locator=f"gifts:{when.isoformat()}",
                    extraction="pdf_text",
                    event_date=when,
                    details={"text": gifts},
                    sha256=got.sha256,
                    office=None,
                )
            )
    out.sort(key=lambda d: d.locator)
    return out
