"""The checked-in list of credible (= Canadian government) web domains.

"Credible" for MapleQuery means published or recorded by a Canadian
government: federal, provincial or territorial governments, their
legislatures, election agencies, and officers of parliament / the
legislature (auditors general, budget officers). One list, used by:

- `search_government_web` as the hosted web_search `allowed_domains`
  filter (subdomains match: `canada.ca` admits `www.canada.ca` and
  `budget.canada.ca`);
- `fetch_gov_document`, which refuses any other host;
- the answer post-pass, which strips links to any other host unless a
  tool returned that exact URL this turn;
- `scripts/truth_eval.py`, which fails an answer that links anywhere else.

Adding a domain is a reviewed code change; `tests/unit/test_gov_domains.py`
pins the shape (registrable domains only, no paths, no duplicates).
"""

from __future__ import annotations

from urllib.parse import urlsplit

FEDERAL: tuple[str, ...] = (
    "canada.ca",  # canada.ca, budget.canada.ca, open.canada.ca, *.service.canada.ca
    "gc.ca",  # statcan.gc.ca, justice.gc.ca, tbs-sct.gc.ca, oag-bvg.gc.ca, ...
    "parl.ca",  # LEGISinfo, Library of Parliament
    "ourcommons.ca",
    "sencanada.ca",
    "elections.ca",
    "pbo-dpb.ca",  # Parliamentary Budget Officer
    "bankofcanada.ca",
    "scc-csc.ca",  # Supreme Court of Canada
    "ethicscanada.ca",  # Conflict of Interest and Ethics Commissioner
    "ethiquecanada.ca",  # same, French
    "scics.ca",  # Canadian Intergovernmental Conference Secretariat
)

PROVINCIAL_TERRITORIAL: tuple[str, ...] = (
    # British Columbia
    "gov.bc.ca",
    "leg.bc.ca",
    "elections.bc.ca",
    "bcauditor.com",
    # Alberta
    "ethicscommissioner.ab.ca",  # Ethics Commissioner of Alberta
    "alberta.ca",
    "assembly.ab.ca",
    "elections.ab.ca",
    "oag.ab.ca",
    # Saskatchewan
    "saskatchewan.ca",
    "gov.sk.ca",
    "legassembly.sk.ca",
    "elections.sk.ca",
    "auditor.sk.ca",
    # Manitoba
    "ethicsmanitoba.ca",  # Ethics Commissioner of Manitoba
    "gov.mb.ca",
    "manitoba.ca",
    "electionsmanitoba.ca",
    "oag.mb.ca",
    # Ontario
    "oico.on.ca",  # Integrity Commissioner of Ontario
    "ontario.ca",
    "ola.org",
    "elections.on.ca",
    "auditor.on.ca",
    "fao-on.org",
    # Quebec
    "ced-qc.ca",  # Commissaire à l'éthique et à la déontologie
    "quebec.ca",
    "gouv.qc.ca",
    "assnat.qc.ca",
    "electionsquebec.qc.ca",
    "vgq.qc.ca",
    "donneesquebec.ca",
    # New Brunswick
    "gnb.ca",
    "legnb.ca",
    "electionsnb.ca",
    # Nova Scotia
    "novascotia.ca",
    "nslegislature.ca",
    "electionsnovascotia.ca",
    # Prince Edward Island
    "princeedwardisland.ca",
    "gov.pe.ca",
    "assembly.pe.ca",
    "electionspei.ca",
    # Newfoundland and Labrador
    "gov.nl.ca",
    "assembly.nl.ca",
    # Yukon
    "yukon.ca",
    "gov.yk.ca",
    "yukonassembly.ca",
    "electionsyukon.ca",
    # Northwest Territories
    "gnwt.ca",
    "ntlegislativeassembly.ca",
    "gov.nt.ca",
    "ntassembly.ca",
    "electionsnwt.ca",
    # Nunavut
    "gov.nu.ca",
    "assembly.nu.ca",
    "elections.nu.ca",
)

GOV_DOMAINS: tuple[str, ...] = FEDERAL + PROVINCIAL_TERRITORIAL


def host_of(url: str) -> str:
    try:
        host = urlsplit(url.strip()).hostname or ""
    except ValueError:
        return ""
    return host.lower().rstrip(".")


def is_gov_host(host: str) -> bool:
    """True when `host` is one of GOV_DOMAINS or a subdomain of one."""
    host = host.lower().rstrip(".")
    if not host:
        return False
    return any(host == d or host.endswith("." + d) for d in GOV_DOMAINS)


def is_gov_url(url: str) -> bool:
    """http(s) URL whose host is on the allowlist."""
    try:
        scheme = urlsplit(url.strip()).scheme.lower()
    except ValueError:
        return False
    return scheme in ("http", "https") and is_gov_host(host_of(url))
