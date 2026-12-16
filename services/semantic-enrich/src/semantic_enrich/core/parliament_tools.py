"""Parliament tools: who an MP is, how they voted, what bills exist,
what they said.

Read live from the House of Commons (ourcommons.ca members, votes and
Hansard XML) and LEGISinfo (parl.ca bill JSON) through
clients/parliament.py — official sources only, and every row's `url` is
the official page for that record. Answers built on it report what the
record shows (votes cast, words spoken) and never characterise motive;
that boundary lives in the system prompt, these functions only return
the record.

Coverage, stated plainly so callers can say it: members since 1997
(36th Parliament); votes and bills for any session the House publishes;
speeches from the most recent `MAX_SITTINGS_SCANNED` sitting days of
Hansard only (one XML file per sitting, scanned newest first).
"""

from __future__ import annotations

import json
import re
import unicodedata
import xml.etree.ElementTree as ET
from collections import Counter
from collections.abc import Iterator
from typing import Any

from semantic_enrich.clients.parliament import (
    LEGISINFO,
    OURCOMMONS,
    ParliamentClient,
    ParliamentError,
    ParliamentNotFoundError,
)

MAX_DETAIL_FETCHES = 5
MAX_SITTINGS_SCANNED = 8

MEMBERS_CURRENT_URL = f"{OURCOMMONS}/Members/en/search/xml"
MEMBERS_ALL_URL = f"{OURCOMMONS}/Members/en/search/xml?p=*"  # every MP since 1997, latest seat each
VOTES_URL = f"{OURCOMMONS}/members/en/votes/xml"
LATEST_HANSARD_URL = f"{OURCOMMONS}/DocumentViewer/en/house/latest/hansard"

_SESSION_RE = re.compile(r"^\d{2,3}-\d$")
_BILL_RE = re.compile(r"^(?:(\d{2,3}-\d)\s*/\s*)?([CS])-?\s*(\d+)$", re.IGNORECASE)
_ID_RE = re.compile(r"^(?:[^()]*\()?(\d+)\)?$")
_HANSARD_XML_RE = re.compile(r"/Content/House/(\d{3,4})/Debates/(\d+)/HAN\d+-E\.XML", re.IGNORECASE)
_HONORIFIC_RE = re.compile(r"^(?:the\s+)?(?:right\s+hon\.?|hon\.?|mr\.?|mrs\.?|ms\.?|miss|dr\.?)\s+", re.I)
_STOP = frozenset(
    ["the", "a", "an", "of", "and", "to", "in", "on", "for", "mp", "minister", "hon", "honourable", "member"]
)


class ParliamentArgsError(ValueError):
    """An argument the model can fix (unknown MP, malformed bill or session)."""


# ── text helpers ──


def norm(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text or "")
    return "".join(c for c in folded if not unicodedata.combining(c)).casefold()


def _tokens(text: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9]+", norm(text)) if t not in _STOP}


def _name_tokens(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", norm(text).replace("'", "").replace("\u2019", ""))


def slugify(name: str) -> str:
    return "-".join(_name_tokens(name))


def _text(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return re.sub(r"\s+", " ", "".join(el.itertext())).strip()


def _xml(client: ParliamentClient, url: str, *, ttl_s: float) -> ET.Element:
    body = client.fetch(url, ttl_s=ttl_s)
    try:
        return ET.fromstring(body)
    except ET.ParseError as exc:
        raise ParliamentError(f"{url}: not XML ({exc})") from exc


def _json(client: ParliamentClient, url: str, *, ttl_s: float) -> Any:
    body = client.fetch(url, ttl_s=ttl_s)
    try:
        return json.loads(body.decode("utf-8-sig"))
    except ValueError as exc:
        raise ParliamentError(f"{url}: not JSON") from exc


def _check_session(session: str | None) -> str | None:
    if session and not _SESSION_RE.match(session):
        raise ParliamentArgsError(f"session {session!r} should look like 45-1 (parliament-session)")
    return session


# ── members ──


def _member(el: ET.Element) -> dict[str, Any]:
    first = el.findtext("PersonOfficialFirstName") or ""
    last = el.findtext("PersonOfficialLastName") or ""
    return {
        "person_id": el.findtext("PersonId") or "",
        "name": f"{first} {last}".strip(),
        "first": first,
        "last": last,
        "party": el.findtext("CaucusShortName") or None,
        "riding": el.findtext("ConstituencyName") or None,
        "province": el.findtext("ConstituencyProvinceTerritoryName") or None,
        "from": (el.findtext("FromDateTime") or "")[:10] or None,
        "to": (el.findtext("ToDateTime") or "")[:10] or None,
    }


def _members(client: ParliamentClient, *, former: bool) -> list[dict[str, Any]]:
    url, ttl = (MEMBERS_ALL_URL, 24 * 3600.0) if former else (MEMBERS_CURRENT_URL, 6 * 3600.0)
    return [_member(el) for el in _xml(client, url, ttl_s=ttl).iter("MemberOfParliament")]


def member_url(m: dict[str, Any]) -> str:
    return f"{OURCOMMONS}/members/en/{slugify(m['name'])}({m['person_id']})"


def _politician_row(m: dict[str, Any], current: bool) -> dict[str, Any]:
    row = {
        "politician": slugify(m["name"]),
        "person_id": m["person_id"],
        "name": m["name"],
        "party": m["party"],
        "riding": m["riding"],
        "province": m["province"],
        "current_mp": current,
        "url": member_url(m),
    }
    if not current:
        row["seat_ended"] = m["to"]
    return row


def find_politician(
    client: ParliamentClient, query: str, *, include_former: bool = False, k: int = 5
) -> list[dict[str, Any]]:
    current = _members(client, former=False)
    id_match = _ID_RE.match(query.strip())
    if id_match:
        pid = id_match.group(1)
        hits = [(m, True) for m in current if m["person_id"] == pid]
        if not hits:
            hits = [(m, False) for m in _members(client, former=True) if m["person_id"] == pid]
        return [_politician_row(m, cur) for m, cur in hits]
    q = _tokens(query)
    if not q:
        raise ParliamentArgsError("give a name or a riding to look up")

    def score(m: dict[str, Any]) -> float:
        name = _tokens(m["name"])
        riding = _tokens(m["riding"] or "")
        s = 0.0
        if q <= name:
            s += 3.0
        s += len(q & name)
        if q <= riding:
            s += 2.0
        s += 0.5 * len(q & riding)
        return s

    best = sorted(((score(m), m, True) for m in current if score(m) > 0), key=lambda r: -r[0])
    # Former MPs only when asked, or when no sitting MP matches well:
    # the all-time list is ~1,200 rows, fetched at most once a day.
    if include_former or not best or best[0][0] < 2.0:
        current_ids = {m["person_id"] for m in current}
        extra = [
            (score(m), m, False)
            for m in _members(client, former=True)
            if m["person_id"] not in current_ids and score(m) > 0
        ]
        best = sorted(best + extra, key=lambda r: -r[0])
    return [_politician_row(m, cur) for _, m, cur in best[:k]]


def _name_matches(m: dict[str, Any], text: str) -> bool:
    return _name_tokens(text) == _name_tokens(m["name"])


def _one(politician: str, hits: list[dict[str, Any]]) -> dict[str, Any]:
    if len(hits) == 1:
        return hits[0]
    listed = "; ".join(
        f"{m['name']} ({m['riding']}, {m['party']}) -> {slugify(m['name'])}({m['person_id']})"
        for m in hits[:6]
    )
    raise ParliamentArgsError(f"{politician!r} matches more than one MP; pass one of: {listed}")


def resolve_member(client: ParliamentClient, politician: str) -> tuple[dict[str, Any], bool]:
    """(member, is_current) for a name, a slug (mark-carney), a slug with
    its PersonId (mark-carney(28286)) or a bare PersonId."""
    p = (politician or "").strip()
    if not p:
        raise ParliamentArgsError("politician is required: a name or the `politician` from find_politician")
    current = _members(client, former=False)
    id_match = _ID_RE.match(p)
    for former in (False, True):
        pool = _members(client, former=True) if former else current
        if id_match:
            hits = [m for m in pool if m["person_id"] == id_match.group(1)]
        else:
            hits = [m for m in pool if _name_matches(m, p)]
        if former:
            current_ids = {m["person_id"] for m in current}
            hits = [m for m in hits if m["person_id"] not in current_ids]
        if hits:
            return _one(politician, hits), not former
    if not id_match:
        # A partial name ('Poilievre') is fine when one sitting MP has it.
        want = set(_name_tokens(p))
        partial = [m for m in current if want and want <= set(_name_tokens(m["name"]))]
        if partial:
            return _one(politician, partial), True
    raise ParliamentArgsError(
        f"no MP named {politician!r}; call find_politician first and pass its `politician` value"
    )


# ── votes ──


def _vote(el: ET.Element) -> dict[str, Any]:
    return {
        "parl": el.findtext("ParliamentNumber") or "",
        "sess": el.findtext("SessionNumber") or "",
        "number": el.findtext("DecisionDivisionNumber") or "",
        "date": (el.findtext("DecisionEventDateTime") or "")[:10] or None,
        "subject": el.findtext("DecisionDivisionSubject") or None,
        "result": el.findtext("DecisionResultName") or None,
        "yea": _int(el.findtext("DecisionDivisionNumberOfYeas")),
        "nay": _int(el.findtext("DecisionDivisionNumberOfNays")),
        "bill": el.findtext("BillNumberCode") or None,
        "ballot": el.findtext("VoteValueName") or None,
    }


def _int(text: str | None) -> int | None:
    try:
        return int(text) if text else None
    except ValueError:
        return None


def vote_url(v: dict[str, Any]) -> str:
    return f"{OURCOMMONS}/members/en/votes/{v['parl']}/{v['sess']}/{v['number']}"


def _vote_row(v: dict[str, Any]) -> dict[str, Any]:
    return {
        "date": v["date"],
        "vote": f"{v['parl']}-{v['sess']}/{v['number']}",
        "description": v["subject"],
        "result": v["result"],
        "yea": v["yea"],
        "nay": v["nay"],
        "bill": v["bill"],
        "url": vote_url(v),
    }


def session_votes(client: ParliamentClient, session: str) -> list[dict[str, Any]]:
    """Every recorded division of `session`, newest first."""
    root = _xml(client, f"{VOTES_URL}?s={session}", ttl_s=3600)
    return [_vote(el) for el in root.iter("Vote")]


def current_session(client: ParliamentClient) -> str:
    first = next(_xml(client, VOTES_URL, ttl_s=3600).iter("Vote"), None)
    if first is None:
        raise ParliamentArgsError("could not determine the current parliamentary session; pass `session`")
    v = _vote(first)
    return f"{v['parl']}-{v['sess']}"


def _member_votes(client: ParliamentClient, m: dict[str, Any], session: str | None) -> list[dict[str, Any]]:
    """The MP's ballots in `session` (default: their latest session), newest first."""
    url = f"{member_url(m)}/votes/xml" + (f"?s={session}" if session else "")
    return [_vote(el) for el in _xml(client, url, ttl_s=1800).iter("MemberVote")]


def _party_breakdown(client: ParliamentClient, v: dict[str, Any]) -> str:
    root = _xml(client, f"{vote_url(v)}/xml", ttl_s=24 * 3600)
    by_party: dict[str, Counter[str]] = {}
    for p in root.iter("VoteParticipant"):
        ballot = p.findtext("VoteValueName") or ""
        if ballot not in ("Yea", "Nay"):
            continue  # paired members did not vote
        by_party.setdefault(p.findtext("CaucusShortName") or "Independent", Counter())[ballot] += 1
    parts = []
    for party, c in sorted(by_party.items(), key=lambda kv: -sum(kv[1].values())):
        (side, n), *_ = c.most_common(1)
        dissent = 1 - n / sum(c.values())
        parts.append(f"{party}: {side}" + (f" ({dissent:.0%} split)" if dissent else ""))
    return "; ".join(parts)


def parse_bill(bill: str, default_session: str) -> tuple[str, str]:
    m = _BILL_RE.match(bill.strip().replace(" ", "")) or _BILL_RE.match(bill.strip())
    if not m:
        raise ParliamentArgsError(f"bill {bill!r} should look like C-4, S-209 or 45-1/C-4 (session/number)")
    return m.group(1) or default_session, f"{m.group(2).upper()}-{m.group(3)}"


def _bill_session(client: ParliamentClient, bill: str, session: str | None) -> tuple[str, str]:
    explicit = _BILL_RE.match(bill.strip().replace(" ", ""))
    if session or (explicit and explicit.group(1)):
        return parse_bill(bill, session or "")
    parse_bill(bill, "")  # validate before spending a request
    return parse_bill(bill, current_session(client))


def parliament_votes(
    client: ParliamentClient,
    *,
    politician: str | None = None,
    bill: str | None = None,
    session: str | None = None,
    limit: int = 15,
) -> list[dict[str, Any]]:
    _check_session(session)
    member = resolve_member(client, politician)[0] if politician else None

    if bill:
        sess, number = _bill_session(client, bill, session)
        bill_votes = [v for v in session_votes(client, sess) if v["bill"] == number][:limit]
        if not bill_votes:
            return []
        if member is not None:
            theirs = {v["number"]: v["ballot"] for v in _member_votes(client, member, sess)}
            rows = []
            for v in bill_votes:
                row = _vote_row(v)
                row["their_ballot"] = theirs.get(v["number"]) or "not recorded"
                rows.append(row)
            return rows
        votes = bill_votes
    elif member is not None:
        rows = []
        for v in _member_votes(client, member, session)[:limit]:
            row = _vote_row(v)
            row["their_ballot"] = v["ballot"]
            rows.append(row)
        return rows
    else:
        votes = session_votes(client, session or current_session(client))[:limit]

    rows = []
    for i, v in enumerate(votes):
        row = _vote_row(v)
        if i < MAX_DETAIL_FETCHES:
            row["by_party"] = _party_breakdown(client, v)
        rows.append(row)
    return rows


# ── bills ──


def bill_url(session: str, number: str) -> str:
    return f"{LEGISINFO}/bill/{session}/{number.lower()}"


def _bill_row(client: ParliamentClient, b: dict[str, Any]) -> dict[str, Any]:
    session = f"{b.get('ParliamentNumber')}-{b.get('SessionNumber')}"
    number = str(b.get("NumberCode") or "")
    readings = [
        str(b.get(k) or "")[:10]
        for k in ("PassedHouseFirstReadingDateTime", "PassedSenateFirstReadingDateTime")
        if b.get(k)
    ]
    try:
        votes = sum(1 for v in session_votes(client, session) if v["bill"] == number)
    except ParliamentNotFoundError:
        votes = 0
    return {
        "bill": f"{session}/{number}",
        "name": b.get("LongTitleEn") or None,
        "short_title": b.get("ShortTitleEn") or None,
        "status": b.get("StatusNameEn") or None,
        "introduced": min(readings) if readings else None,
        "became_law": bool(b.get("ReceivedRoyalAssent")),
        "sponsor": str(b.get("SponsorPersonName") or "").strip() or None,
        "recorded_votes": votes,
        "url": bill_url(session, number),
    }


def _bill_detail(client: ParliamentClient, session: str, number: str) -> dict[str, Any] | None:
    """The bill's own LEGISinfo record, or None when LEGISinfo has no such bill."""
    try:
        body = _json(client, f"{bill_url(session, number)}/json", ttl_s=3600)
    except ParliamentNotFoundError:
        return None
    if isinstance(body, list) and body and isinstance(body[0], dict):
        return body[0]
    raise ParliamentError(f"LEGISinfo {session}/{number}: unexpected response shape")


def find_bills(
    client: ParliamentClient, query: str, *, session: str | None = None, k: int = 5
) -> list[dict[str, Any]]:
    _check_session(session)
    if _BILL_RE.match(query.strip().replace(" ", "")) or _BILL_RE.match(query.strip()):
        sess, number = _bill_session(client, query, session)
        detail = _bill_detail(client, sess, number)
        return [_bill_row(client, detail)] if detail else []
    sess = session or current_session(client)
    bills = _json(client, f"{LEGISINFO}/bills/json?parlsession={sess}", ttl_s=6 * 3600)
    if not isinstance(bills, list):
        raise ParliamentError("LEGISinfo bills: unexpected response shape")
    q = _tokens(query)
    scored = []
    for b in bills:
        if not isinstance(b, dict):
            continue
        title = _tokens(f"{b.get('LongTitleEn') or ''} {b.get('ShortTitleEn') or ''}")
        hit = len(q & title)
        if hit:
            scored.append((hit, b))
    scored.sort(key=lambda r: -r[0])
    rows = []
    for _, b in scored[: min(k, MAX_DETAIL_FETCHES)]:
        # The session list leaves the sponsor blank; the bill's own record
        # carries it. A bill listed but not (yet) served keeps its list row.
        detail = _bill_detail(client, sess, str(b.get("NumberCode") or ""))
        rows.append(_bill_row(client, detail or b))
    return rows


# ── speeches (Hansard) ──


def hansard_xml_url(parl_sess: str, sitting: int) -> str:
    return f"{OURCOMMONS}/Content/House/{parl_sess}/Debates/{sitting:03d}/HAN{sitting:03d}-E.XML"


def latest_sitting(client: ParliamentClient) -> tuple[str, int]:
    """('451', 182): the parliament+session code and number of the most
    recent sitting whose Hansard is published."""
    page = client.fetch(LATEST_HANSARD_URL, ttl_s=1800).decode("utf-8", "replace")
    m = _HANSARD_XML_RE.search(page)
    if not m:
        raise ParliamentError("ourcommons.ca: latest Hansard page has no XML link")
    return m.group(1), int(m.group(2))


def _sitting_date(root: ET.Element) -> str:
    items = {e.get("Name"): (e.text or "").strip() for e in root.iter("ExtractedItem")}
    y, mo, d = items.get("MetaDateNumYear"), items.get("MetaDateNumMonth"), items.get("MetaDateNumDay")
    return f"{y}-{int(mo):02d}-{int(d):02d}" if y and mo and d else ""


def _interventions(el: ET.Element, order: str = "", subject: str = "") -> Iterator[tuple[str, ET.Element]]:
    """(topic, Intervention) in document order; topic = order of business
    / the outermost titled subject (for Government Orders, the bill)."""
    for child in el:
        if child.tag == "OrderOfBusiness":
            yield from _interventions(child, _text(child.find("OrderOfBusinessTitle")), "")
        elif child.tag == "SubjectOfBusiness":
            yield from _interventions(child, order, subject or _text(child.find("SubjectOfBusinessTitle")))
        elif child.tag == "Intervention":
            yield " / ".join(t for t in (order, subject) if t), child
        else:
            yield from _interventions(child, order, subject)


def _speaker_matches(m: dict[str, Any], affiliation: str) -> bool:
    """Is this Hansard byline ('Right Hon. Mark Carney (Prime Minister, Lib.)',
    'Anna Roberts (King—Vaughan, CPC)', 'Roman Baber') the member?"""
    name = _HONORIFIC_RE.sub("", affiliation.split(" (")[0].strip())
    toks, mine = _name_tokens(name), _name_tokens(m["name"])
    if not toks or toks == mine:
        return bool(toks)
    last = _name_tokens(m["last"])
    first = _name_tokens(m["first"])
    # Hansard prints the usual first name (Bob, not Robert): accept the
    # official last name plus the same first initial, or plus the riding.
    if last and toks[-len(last) :] == last:
        if m["riding"] and norm(m["riding"]) in norm(affiliation):
            return True
        return bool(first) and toks[0][:1] == first[0][:1]
    return False


def politician_speeches(
    client: ParliamentClient,
    *,
    politician: str,
    query: str | None = None,
    since: str | None = None,
    limit: int = 8,
) -> tuple[list[dict[str, Any]], int]:
    """(matching speech excerpts, the MP's interventions scanned).

    Scans Hansard XML for the latest `MAX_SITTINGS_SCANNED` sitting days,
    newest first; stops early without a `query` once `limit` speeches are
    in hand, and at the first sitting older than `since`."""
    member, _ = resolve_member(client, politician)
    parl_sess, latest = latest_sitting(client)
    session = f"{parl_sess[:-1]}-{parl_sess[-1]}"
    q = _tokens(query or "")
    scanned = 0
    rows: list[tuple[int, dict[str, Any]]] = []
    for sitting in range(latest, max(0, latest - MAX_SITTINGS_SCANNED), -1):
        if not q and len(rows) >= limit:
            break
        try:
            root = _xml(client, hansard_xml_url(parl_sess, sitting), ttl_s=24 * 3600)
        except ParliamentNotFoundError:
            continue  # numbering gap
        date = _sitting_date(root)
        if since and date and date < since:
            break
        body = root.find("HansardBody")
        items = list(_interventions(body if body is not None else root))
        # A byline names the member once, then shortens to the office
        # ('Prime Minister'); the affiliation DbId ties those together.
        ids = {
            a.get("DbId")
            for _, iv in items
            for a in iv.iterfind("PersonSpeaking/Affiliation")
            if _speaker_matches(member, _text(a))
        }
        for topic, iv in items:
            aff = iv.find("PersonSpeaking/Affiliation")
            # Not filtered on Type: Hansard marks a speech resumed after an
            # interruption 'Interjection' too, and it can be the substance.
            if aff is None or aff.get("DbId") not in ids:
                continue
            scanned += 1
            text = " ".join(_text(p) for p in iv.iterfind("Content/ParaText"))
            if not text:
                continue
            hits = len(q & _tokens(text + " " + topic)) if q else 1
            if q and not hits:
                continue
            excerpt = text
            if q:
                low = norm(text)
                pos = min((low.find(t) for t in q if low.find(t) >= 0), default=0)
                start = max(0, pos - 250)
                excerpt = ("…" if start else "") + text[start : start + 600]
            elif len(excerpt) > 600:
                excerpt = excerpt[:600] + "…"
            url = f"{OURCOMMONS}/DocumentViewer/en/{session}/house/sitting-{sitting}/hansard"
            rows.append(
                (
                    hits,
                    {
                        "date": date,
                        "topic": topic or None,
                        "said": excerpt,
                        "url": f"{url}#Int-{iv.get('id')}" if iv.get("id") else url,
                    },
                )
            )
    # Most on-topic first, then newest; shown newest-first.
    rows.sort(key=lambda r: (-r[0], [-ord(c) for c in r[1]["date"]]))
    picked = sorted((r for _, r in rows[:limit]), key=lambda r: r["date"], reverse=True)
    return picked, scanned
