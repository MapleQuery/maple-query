"""Structural rule: curate identifies itself honestly to every source.

Adapters never override the User-Agent and nothing in the package
impersonates a browser. If a site refuses the honest client, the source
is recorded as blocked in source_coverage instead.
"""

from __future__ import annotations

import re
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "src" / "curate"

BROWSER_SIGNATURES = re.compile(r"AppleWebKit|KHTML|Gecko\)|Chrome/|Safari/|Windows NT|Macintosh;")


def _sources() -> list[Path]:
    return sorted(SRC.rglob("*.py"))


def test_no_browser_user_agent_strings() -> None:
    offenders = [str(p.relative_to(SRC)) for p in _sources() if BROWSER_SIGNATURES.search(p.read_text())]
    assert offenders == [], f"browser-impersonating User-Agent found in: {offenders}"


def test_adapters_do_not_override_user_agent() -> None:
    adapters = SRC / "core" / "politicians" / "adapters"
    offenders = [
        p.name for p in sorted(adapters.glob("*.py")) if re.search(r"[\"']User-Agent[\"']", p.read_text())
    ]
    assert offenders == [], f"adapters must use the client's honest User-Agent: {offenders}"


def test_default_user_agent_names_maplequery() -> None:
    from curate.clients.http import DEFAULT_UA

    assert DEFAULT_UA.startswith("MapleQuery")
