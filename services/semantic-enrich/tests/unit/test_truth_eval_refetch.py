"""The StatCan re-fetch must compare each series to its own coordinate.

Regression: it once re-read only the first coordinate and compared every
row to it, so any multi-series answer 'disagreed'; WDS also answers a batch
out of request order."""

from __future__ import annotations

import importlib.util
import io
import json
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "truth_eval.py"


@pytest.fixture(scope="module")
def te() -> Any:
    spec = importlib.util.spec_from_file_location("truth_eval_under_test", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _wds(*series: tuple[str, list[tuple[str, float]]]) -> bytes:
    return json.dumps(
        [
            {
                "status": "SUCCESS",
                "object": {
                    "coordinate": coord,
                    "vectorDataPoint": [{"refPer": ref, "value": v} for ref, v in points],
                },
            }
            for coord, points in series
        ]
    ).encode()


def _evidence(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "source": "statcan",
        "request": {"product_id": 11100007, "coordinates": ["5.1.2.3.0", "5.1.2.5.0"], "latest_n": 2},
        "rows": rows,
    }


ROWS = [
    {"series": "Wages", "period": "2023", "value": 27843940000},
    {"series": "Dividends", "period": "2023", "value": 2133465000},
]


def _serve(monkeypatch: pytest.MonkeyPatch, te: Any, body: bytes) -> list[Any]:
    sent: list[Any] = []

    def fake_urlopen(req: Any, timeout: float = 0) -> Any:
        sent.append(json.loads(req.data))
        return io.BytesIO(body)

    monkeypatch.setattr(te.urllib.request, "urlopen", fake_urlopen)
    return sent


def test_every_series_is_checked_against_its_own_coordinate_in_any_order(
    te: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    # WDS answers in reverse order; values are in thousands (scalar 3).
    body = _wds(("5.1.2.5.0", [("2023-01-01", 2133465.0)]), ("5.1.2.3.0", [("2023-01-01", 27843940.0)]))
    sent = _serve(monkeypatch, te, body)
    assert te._statcan_refetch(_evidence(ROWS)) is True
    assert [x["coordinate"] for x in sent[0]] == ["5.1.2.3.0", "5.1.2.5.0"]


def test_a_value_from_the_wrong_series_disagrees(te: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    swapped = [dict(ROWS[0], value=2133465000), dict(ROWS[1], value=27843940000)]
    body = _wds(("5.1.2.3.0", [("2023-01-01", 27843940.0)]), ("5.1.2.5.0", [("2023-01-01", 2133465.0)]))
    _serve(monkeypatch, te, body)
    assert te._statcan_refetch(_evidence(swapped)) is False


def test_a_wrong_number_disagrees(te: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    body = _wds(("5.1.2.3.0", [("2023-01-01", 27843940.0)]), ("5.1.2.5.0", [("2023-01-01", 2133465.0)]))
    _serve(monkeypatch, te, body)
    assert te._statcan_refetch(_evidence([dict(ROWS[0], value=30000000000), ROWS[1]])) is False
