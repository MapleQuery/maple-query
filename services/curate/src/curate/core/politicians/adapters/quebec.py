"""Québec sources for the Premier (Paul St-Pierre Plamondon).

- Assemblée nationale member page: expense reports per fiscal year
  (ASP.NET form, one postback per year) and bills he introduced.
- SEAO (Données Québec): contract awards by the Ministère du Conseil
  exécutif, from the monthly OCDS JSON files (department spending).
- Élections Québec bulk contributions CSV, aggregated per campaign;
  donor names are never kept.
- Commissaire à l'éthique et à la déontologie: yearly summaries of the
  declaration of personal interests, and gift declarations (text PDFs).
"""

from __future__ import annotations

import csv
import hashlib
import html as htmllib
import json
import re
from collections import defaultdict
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

from curate.core.politicians.adapters._common import has_text_layer, parse_date, pdf_pages, strip_tags
from curate.core.politicians.model import AdapterContext, Draft, SourceShapeError, money

ASSNAT = "https://www.assnat.qc.ca"
_INPUT = re.compile(r"<input\b[^>]*>", re.I)
_ATTR = re.compile(r'([\w:-]+)="([^"]*)"')


def _h(*parts: Any, n: int = 12) -> str:
    return hashlib.sha256("\x1f".join(str(p) for p in parts).encode()).hexdigest()[:n]


def _hidden(body: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for tag in _INPUT.findall(body):
        attrs = dict(_ATTR.findall(tag))
        if attrs.get("type", "").lower() == "hidden" and "name" in attrs:
            out[attrs["name"]] = htmllib.unescape(attrs.get("value", ""))
    return out


def _options(body: str, name: str) -> list[tuple[str, str]]:
    m = re.search(rf'<select name="{re.escape(name)}".*?</select>', body, re.S)
    if not m:
        return []
    return [
        (htmllib.unescape(v), strip_tags(t))
        for v, t in re.findall(r'<option[^>]*value="([^"]*)"[^>]*>(.*?)</option>', m[0], re.S)
    ]


# ── Member expense reports (assnat.qc.ca) ──

_EXP_PREFIX = "ctl00$ColCentre$ContenuColonneGauche$OngletDepenses$"
_ITEM = re.compile(
    r"<ul class='niveau(\d)'>|<h3>(.*?)</h3>|"
    r"<li><span class='titre'>(.*?)</span><span class='valeur'>(.*?)</span></li>",
    re.S,
)


def _expense_lines(body: str) -> list[tuple[str, int, str, str]]:
    """(section, level, label, value) in page order, from the nested
    lists under each <h3> of the expense report."""
    start = body.find("rapportDivulgation")
    if start < 0:
        return []
    out: list[tuple[str, int, str, str]] = []
    section, level = "", 1
    for lvl, h3, label, value in _ITEM.findall(body[start - 200 :]):
        if h3:
            section = strip_tags(h3)
        elif lvl:
            level = int(lvl)
        elif label:
            out.append((section, level, strip_tags(label), strip_tags(value)))
    return out


def assnat_member_expenses(ctx: AdapterContext) -> list[Draft]:
    """Every budget line of the member's expense reports, fiscal years
    since `since_year`. A line that has sub-lines is their total, so it
    is marked cumulative; counts (number of trips) go into details."""
    url = f"{ASSNAT}/en/deputes/{ctx.param('member_slug')}/depenses.html"
    first = ctx.http.get(url)
    body = first.text()
    years = [v for v, _t in _options(body, _EXP_PREFIX + "ddlSelecteurAnnees") if v.isdigit()]
    if not years:
        raise SourceShapeError(f"{url}: no fiscal-year selector")
    since = int(ctx.param("since_year", 2022))
    out: list[Draft] = []
    for year_s in sorted(years):
        year = int(year_s)
        if year < since:
            continue
        form = _hidden(body) | {
            _EXP_PREFIX + "ddlSelecteurAnnees": year_s,
            _EXP_PREFIX + "btnRechercher": "Search",
        }
        got = ctx.http.post(url, data=form)
        page = got.text()
        shown = re.search(r'selected="selected" value="(\d{4})"', page)
        if not shown or shown[1] != year_s:
            raise SourceShapeError(f"{url}: asked for {year_s}, page shows {shown and shown[1]}")
        lines = _expense_lines(page)
        if not lines:
            ctx.quarantine("year_without_report", year_s)
            continue
        fy = f"{year}-{str(year + 1)[2:]}"
        path: dict[int, str] = {}
        for i, (section, level, label, value) in enumerate(lines):
            path = {k: v for k, v in path.items() if k < level}
            path[level] = label
            if "$" not in value:
                continue  # a count (e.g. number of trips), kept with its parent below
            nxt = lines[i + 1] if i + 1 < len(lines) else None
            has_children = nxt is not None and nxt[0] == section and nxt[1] > level and "$" in nxt[3]
            counts = {}
            if nxt is not None and nxt[1] > level and "$" not in nxt[3]:
                counts[nxt[2]] = nxt[3]
            trail = " > ".join(path[k] for k in sorted(path))
            loc = f"{fy}:{section}:{trail}"
            try:
                amount = money(value)
            except ValueError:
                ctx.quarantine("bad_amount", loc)
                continue
            heading = re.sub(r"\s*\d{4}-\d{4}$", "", section)
            out.append(
                Draft(
                    record_type="member_expense_line",
                    title=f"{label} ({heading}, {fy})",
                    source_url=url,
                    locator=loc,
                    extraction="html",
                    period_start=date(year, 4, 1),
                    period_end=date(year + 1, 3, 31),
                    fiscal_year=fy,
                    amount=amount,
                    is_cumulative=has_children,
                    details={"section": section, "budget_line": trail, **counts},
                    sha256=got.sha256,
                    office="member",
                )
            )
    return out


# ── Bills introduced (assnat.qc.ca) ──

_BILLS_PREFIX = "ctl00$ColCentre$ContenuColonneGauche$OngletProjetsDeLoi$"
_BILL_ROW = re.compile(
    r"<tr>\s*<td>\s*(\d+)\s*</td>\s*<td>\s*<a href='(/[^']*projet-loi-(\d+)-(\d+)-(\d+)\.html)'>(.*?)</a>",
    re.S,
)


def assnat_bills(ctx: AdapterContext) -> list[Draft]:
    """Bills the member introduced, all sessions; each bill page must name
    the member as sponsor (exact spelling in `names`)."""
    url = f"{ASSNAT}/en/deputes/{ctx.param('member_slug')}/projetsDeLoi.html"
    body = ctx.http.get(url).text()
    if _BILLS_PREFIX + "ddlChoixSession" not in body:
        raise SourceShapeError(f"{url}: no session selector")
    form = _hidden(body) | {_BILLS_PREFIX + "ddlChoixSession": "0", _BILLS_PREFIX + "btnRechercher": "Search"}
    page = ctx.http.post(url, data=form).text()
    out: list[Draft] = []
    for num, path, _n, leg, sess, title in _BILL_ROW.findall(page):
        bill_url = f"{ASSNAT}{path}"
        got = ctx.http.get(bill_url)
        text = strip_tags(re.sub(r"<(script|style)\b.*?</\1>", " ", got.text(), flags=re.S))
        sponsor = re.search(r"Sponsor (.+?) , Member for", text)
        if not sponsor or not ctx.matches(sponsor[1]):
            ctx.quarantine("sponsor_not_matched_on_bill_page", bill_url)
            continue
        intro = re.search(r"Introduction .*? Sitting held on ([A-Z][a-z]+ \d{1,2}, \d{4})", text)
        assent = re.search(r"Date of assent: ([A-Z][a-z]+ \d{1,2}, \d{4})", text)
        kind = re.search(r"Type (.+?) This bill", text)
        try:
            introduced = parse_date(intro[1]) if intro else None
            assented = parse_date(assent[1]) if assent else None
        except ValueError:
            ctx.quarantine("bad_date", bill_url)
            continue
        out.append(
            Draft(
                record_type="bill_sponsored",
                title=f"Bill {num}: {strip_tags(title)}",
                source_url=bill_url,
                locator=f"{leg}-{sess}:{num}",
                extraction="html",
                event_date=introduced,
                details={
                    "bill_type": kind[1] if kind else None,
                    "legislature": leg,
                    "session": sess,
                    "assented": assented,
                    "status": "assented" if assented else None,
                },
                sha256=got.sha256,
                office=None,
            )
        )
    return out


# ── SEAO contract awards (Données Québec) ──

CKAN_QC = "https://www.donneesquebec.ca/recherche/api/3/action/package_show"
SEAO_PACKAGE = "systeme-electronique-dappel-doffres-seao"
_MONTHLY = re.compile(r"mensuel_(\d{4})(\d{2})(\d{2})_(\d{4})(\d{2})(\d{2})\.json$")


def _iter_releases(path: Path) -> Any:
    """Releases of an OCDS release package one at a time (the monthly
    files are ~70 MB: decode element by element, not as one object)."""
    text = path.read_text(encoding="utf-8")
    start = text.find('"releases"')
    if start < 0:
        raise SourceShapeError("SEAO file has no releases array")
    i = text.index("[", start) + 1
    dec = json.JSONDecoder()
    n = len(text)
    while i < n:
        while i < n and text[i] in " \t\r\n,":
            i += 1
        if i >= n or text[i] == "]":
            return
        obj, i = dec.raw_decode(text, i)
        yield obj


def seao_contracts(ctx: AdapterContext) -> list[Draft]:
    """Contract awards whose buyer is the Ministère du Conseil exécutif,
    signed on or after `since`. Monthly files only (weekly ones repeat
    them). The latest release of each award wins."""
    since = parse_date(ctx.param("since"))
    if since is None:
        raise SourceShapeError("seao_contracts needs params.since")
    buyers = {str(b).casefold() for b in ctx.param("buyers", [])}
    got = ctx.http.get(CKAN_QC, params={"id": str(ctx.param("package", SEAO_PACKAGE))}).json()
    if not got.get("success"):
        raise SourceShapeError(f"donneesquebec package_show failed: {got.get('error')}")
    files = []
    for res in got["result"].get("resources", []):
        m = _MONTHLY.search(str(res.get("url") or ""))
        if m and date(int(m[4]), int(m[5]), int(m[6])) >= since:
            files.append((m[1] + m[2], str(res["url"])))
    if not files:
        raise SourceShapeError(f"no monthly SEAO file ends on or after {since}")
    awards: dict[str, Draft] = {}
    for _month, url in sorted(files):
        dl = ctx.http.download(url, archive_as=ctx.archive_key())
        try:
            for rel in _iter_releases(dl.path):
                buyer = str((rel.get("buyer") or {}).get("name") or "")
                if buyer.casefold() not in buyers:
                    continue
                tender = rel.get("tender") or {}
                docs = [d.get("url") for d in tender.get("documents") or [] if d.get("url")]
                for award in rel.get("awards") or []:
                    contract: dict[str, Any] = next(
                        (c for c in rel.get("contracts") or [] if c.get("awardID") == award.get("id")), {}
                    )
                    key = f"{rel.get('ocid')}:{award.get('id')}"
                    try:
                        when = parse_date(str(contract.get("dateSigned") or award.get("date") or "")[:10])
                        value = money((contract.get("value") or award.get("value") or {}).get("amount"))
                    except ValueError:
                        ctx.quarantine("bad_date_or_value", key)
                        continue
                    if when is None or when < since:
                        continue
                    suppliers = ", ".join(str(s.get("name")) for s in award.get("suppliers") or [])
                    awards[key] = Draft(
                        record_type="contract",
                        title=str(tender.get("title") or "Contract"),
                        source_url=url,
                        locator=key,
                        extraction="json",
                        event_date=when,
                        amount=value,
                        counterparty=suppliers or None,
                        details={
                            "buying_department": buyer,
                            "tender_id": tender.get("id"),
                            "procurement_method": tender.get("procurementMethodDetails"),
                            "rationale": tender.get("procurementMethodRationale"),
                            "category": tender.get("mainProcurementCategory"),
                            "seao_notice": docs[0] if docs else None,
                            "release_date": rel.get("date"),
                            "note": "Department contract, not personal spending.",
                        },
                        sha256=dl.sha256,
                        office=None,
                    )
        except json.JSONDecodeError as exc:
            raise SourceShapeError(f"{url}: {exc}") from exc
        finally:
            dl.path.unlink(missing_ok=True)
    return [awards[k] for k in sorted(awards)]


# ── Élections Québec contributions (bulk CSV) ──

EQ_CSV = "https://donnees.electionsquebec.qc.ca/production/provincial/financement/contribution/contributions-pro-fr.csv"


def electionsquebec_contributions(ctx: AdapterContext) -> list[Draft]:
    """Totals per (entity type, party, campaign date, financial year) of
    contributions where the person is the 'Personne candidate' (his
    campaigns, e.g. the 2020 PQ leadership). Donors are counted only."""
    dl = ctx.http.download(str(ctx.param("url", EQ_CSV)), archive_as=ctx.archive_key())
    groups: dict[tuple[str, str, str, str], dict[str, Any]] = defaultdict(
        lambda: {"rows": 0, "payments": 0, "total": Decimal(0)}
    )
    header_seen = False
    try:
        with dl.path.open(encoding="latin-1", newline="") as fh:
            reader = csv.reader(fh, delimiter=";")
            header: list[str] = []
            for row in reader:
                if not header_seen:
                    if row and row[0] == "Type d'entité politique":
                        header, header_seen = row, True
                    continue
                r = dict(zip(header, row, strict=False))
                if not ctx.matches(r.get("Personne candidate")):
                    continue
                key = (
                    r.get("Type d'entité politique", ""),
                    r.get("Entité politique", ""),
                    r.get("Date de l'événement", ""),
                    r.get("Année financière", ""),
                )
                g = groups[key]
                try:
                    g["total"] += money(r.get("Montant total")) or Decimal(0)
                    g["payments"] += int(r.get("Nombre de versements des donateurs") or 0)
                except ValueError:
                    ctx.quarantine("bad_amount", "|".join(key))
                    continue
                g["rows"] += 1
    finally:
        dl.path.unlink(missing_ok=True)
    if not header_seen:
        raise SourceShapeError("Élections Québec CSV: header row not found")
    out: list[Draft] = []
    for key, g in sorted(groups.items()):
        etype, entity, event, fyear = key
        try:
            when = parse_date(event) if event else None
        except ValueError:
            when = None
        out.append(
            Draft(
                record_type="contributions_summary",
                title=f"Contributions to his campaign ({entity}, {etype.lower()}"
                + (f" of {event}" if event else "")
                + f"), financial year {fyear}",
                source_url=str(ctx.param("url", EQ_CSV)),
                locator=_h(*key, n=24),
                extraction="csv",
                event_date=when,
                fiscal_year=fyear or None,
                amount=g["total"],
                details={
                    "entity_type": etype,
                    "party": entity,
                    "campaign_date": event,
                    "financial_year": fyear,
                    "donor_rows": g["rows"],
                    "payments": g["payments"],
                    "note": "Total of donor-year rows in Élections Québec's file; donors are not named here.",
                },
                sha256=dl.sha256,
                office=None,
            )
        )
    return out


# ── Ethics Commissioner: declaration summaries and gift declarations ──

CED = "https://www.ced-qc.ca"
_DOC = re.compile(r'<a href="(https://www\.ced-qc\.ca/fr/document/(\d+))"[^>]*>([^<]+)</a>')


def _ced_documents(ctx: AdapterContext, index_url: str) -> list[tuple[str, str, str]]:
    """(url, doc id, label) of the documents listed under the person's
    entry ('St-Pierre Plamondon, Paul (Camille-Laurin)') on an index."""
    body = ctx.http.get(index_url).text()
    out: list[tuple[str, str, str]] = []
    for m in re.finditer(r"<li>\s*([^<]+?)\s*<ul>(.*?)</ul>", body, re.S):
        entry = htmllib.unescape(m[1]).strip()
        name = re.sub(r"\s*\([^)]*\)\s*$", "", entry)
        if ctx.matches(name):
            out.extend((u, i, strip_tags(lbl)) for u, i, lbl in _DOC.findall(m[2]))
    if "registres-publics" not in body:
        raise SourceShapeError(f"{index_url}: not a register index")
    return out


_GAP = re.compile(r"\s{3,}(?=\S)")


def _two_columns(text: str, min_col: int) -> list[tuple[str, str]]:
    """Split a label/value PDF layout: the value is the text after the
    first wide gap (3+ spaces) that ends at or past `min_col`; a line
    with no such gap is all label (or, if it starts past `min_col`, a
    wrapped value)."""
    out = []
    for line in text.splitlines():
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        if indent >= min_col:
            out.append(("", line.strip()))
            continue
        cut = next((m.end() for m in _GAP.finditer(line) if m.end() >= min_col), None)
        if cut is None:
            out.append((line.strip(), ""))
        else:
            out.append((line[:cut].strip(), line[cut:].strip()))
    return out


_SECTION_TITLES = {
    "C": "income_and_benefits_10000_plus",
    "D": "property_subject_to_expropriation",
    "E": "professional_or_business_activity",
    "F": "benefits_from_government_contracts",
    "G": "blind_trust_or_mandate",
    "H": "companies_and_entities_named",
    "I": "other_information",
}


def _declaration_sections(lines: list[tuple[str, str]]) -> dict[str, str]:
    """Group the summary's (label, value) lines into sections C to I.
    A section's label block ends at its 'art. 40 ...' line; value lines
    with no label beside them after that still belong to it. The section
    letter sits somewhere inside its label block."""
    blocks: list[dict[str, Any]] = []
    cur: dict[str, Any] = {"letter": None, "values": [], "closed": True}
    for left, right in lines:
        if left and cur["closed"]:
            cur = {"letter": None, "values": [], "closed": False}
            blocks.append(cur)
        m = re.match(r"([A-I])(?:\s|$)", left)
        if m:
            cur["letter"] = m[1]
        if right and not re.fullmatch(r"-\d+-", right):
            cur["values"].append(right)
        if "art. 40" in left or (m and m[1] in "AB") or left.startswith("Préparé par"):
            cur["closed"] = True
    return {
        # Private-use glyphs are the PDF's bullet symbols.
        _SECTION_TITLES[b["letter"]]: " ".join(re.sub(r"[\ue000-\uf8ff]", " ", " ".join(b["values"])).split())
        for b in blocks
        if b["letter"] in _SECTION_TITLES and b["values"]
    }


def ced_declarations(ctx: AdapterContext) -> list[Draft]:
    """Each yearly summary of the declaration of personal interests:
    one record, sections A to I in details."""
    out: list[Draft] = []
    for url, doc, label in _ced_documents(ctx, str(ctx.param("index_url"))):
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        text = "\n".join(pages)
        member = re.search(r"Membre\s*:\s+(.+)", text)
        if not member or not ctx.matches(member[1].strip()):
            ctx.quarantine("member_not_matched_in_pdf", url)
            continue
        sections = _declaration_sections(_two_columns(text, int(ctx.param("value_column", 45))))
        # "Préparé par le bureau ... 2025-    05-    29" (the PDF spaces the date out).
        prepared = re.search(r"Préparé par.*?(\d{4})-\s*(\d{1,2})-\s*(\d{1,2})", text, re.S)
        when = date(int(prepared[1]), int(prepared[2]), int(prepared[3])) if prepared else None
        out.append(
            Draft(
                record_type="interests_declaration_summary",
                title=f"Sommaire de la déclaration des intérêts personnels {label.split(' (')[0]}",
                source_url=url,
                locator=f"doc:{doc}",
                extraction="pdf_text",
                event_date=when,
                details={"period": label.split(" (")[0], **sections},
                sha256=got.sha256,
                office="member",
            )
        )
    return out


_GIFT_LABELS = {
    "Nom": "name",
    "Circonscription": "riding",
    "Date de réception du don": "received",
    "Nom de la personne qui offre le don": "giver",
    "Description du don": "description",
    "Circonstances de la réception du don": "circumstances",
    "Valeur": "value",
    "Date de la déclaration": "declared",
}


def ced_gifts(ctx: AdapterContext) -> list[Draft]:
    """Gift / hospitality declarations (over $200) filed with the
    Commissioner: one record per declaration form."""
    out: list[Draft] = []
    for url, doc, _label in _ced_documents(ctx, str(ctx.param("index_url"))):
        got = ctx.http.get(url, archive_as=ctx.archive_key())
        pages = pdf_pages(got.body)
        if not has_text_layer(pages):
            ctx.quarantine("scanned_pdf_no_text_layer", url)
            continue
        text = "\n".join(pages)
        anchor = re.search(r"^\s*Nom\s{2,}(\S.*)$", text, re.M)
        if not anchor or not ctx.matches(anchor[1].strip()):
            ctx.quarantine("member_not_matched_in_pdf", url)
            continue
        fields: dict[str, list[str]] = defaultdict(list)
        current = ""
        for left, right in _two_columns(text, int(ctx.param("value_column", 30))):
            for label, key in sorted(_GIFT_LABELS.items(), key=lambda kv: -len(kv[0])):
                if left.startswith(label):
                    current = key
                    break
            else:
                if left and not right:
                    current = ""  # a heading line ends the previous field
            if current and right:
                fields[current].append(right)
        f = {k: " ".join(" ".join(v).split()) for k, v in fields.items()}
        try:
            received = parse_date(f.get("received"))
            declared = parse_date(f.get("declared"))
        except ValueError:
            ctx.quarantine("bad_date", url)
            continue
        value = None
        if f.get("value"):
            try:
                value = money(f["value"])
            except ValueError:
                value = None
        out.append(
            Draft(
                record_type="gift",
                title=f.get("description") or "Gift, benefit or hospitality declared",
                source_url=url,
                locator=f"doc:{doc}",
                extraction="pdf_text",
                event_date=received or declared,
                amount=value,
                counterparty=f.get("giver"),
                details={
                    "circumstances": f.get("circumstances"),
                    "declared_on": declared,
                    "threshold": "over $200",
                },
                sha256=got.sha256,
                office="member",
            )
        )
    return out
