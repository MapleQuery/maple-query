"""Every host `curate politicians` may cite is on the agent's government
allowlist, so no politician_profile link is ever stripped by the answer
post-pass or failed by truth_eval. Parses curate's registry source (a
separate package) instead of importing it."""

from __future__ import annotations

import ast
from pathlib import Path

from semantic_enrich.core.gov_domains import is_gov_url

REGISTRY = Path(__file__).resolve().parents[3] / "curate/src/curate/core/politicians/registry.py"


def _tuple(name: str) -> tuple[str, ...]:
    tree = ast.parse(REGISTRY.read_text())
    for node in tree.body:
        if isinstance(node, ast.AnnAssign | ast.Assign):
            targets = [node.target] if isinstance(node, ast.AnnAssign) else node.targets
            if any(isinstance(t, ast.Name) and t.id == name for t in targets):
                assert node.value is not None
                return tuple(ast.literal_eval(node.value))
    raise AssertionError(f"{name} not found in {REGISTRY}")


def test_curate_citable_hosts_are_government() -> None:
    hosts = _tuple("GOVERNMENT_HOSTS")
    assert len(hosts) > 40
    assert [h for h in hosts if not is_gov_url(f"https://{h}/x")] == []


def test_vendor_file_hosts_are_not_citable() -> None:
    for h in _tuple("GOVERNMENT_FILE_HOSTS"):
        assert not is_gov_url(f"https://{h}/x"), h
