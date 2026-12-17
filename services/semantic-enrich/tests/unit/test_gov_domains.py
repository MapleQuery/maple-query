from __future__ import annotations

import re

from semantic_enrich.core.gov_domains import GOV_DOMAINS, is_gov_host, is_gov_url


def test_list_shape() -> None:
    assert len(GOV_DOMAINS) == len(set(GOV_DOMAINS))
    for d in GOV_DOMAINS:
        assert re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", d), d
    # No entry is a subdomain of another entry (redundant).
    for d in GOV_DOMAINS:
        assert not any(d != e and d.endswith("." + e) for e in GOV_DOMAINS), d


def test_matching() -> None:
    assert is_gov_url("https://www.canada.ca/en/x.html")
    assert is_gov_url("https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000401")
    assert is_gov_url("https://budget.canada.ca/2025/home-accueil-en.html")
    assert is_gov_host("www.ola.org")
    assert not is_gov_url("https://en.wikipedia.org/wiki/Canada")
    assert not is_gov_url("https://notcanada.ca/x")
    assert not is_gov_url("https://canada.ca.evil.com/x")
    assert not is_gov_url("ftp://canada.ca/x")
    assert not is_gov_url("javascript:alert(1)")
