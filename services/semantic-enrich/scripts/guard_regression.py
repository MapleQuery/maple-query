"""Run the system-guard regression set (eval/guard-regression.yaml)
several times and report block rates per arm.

Two kinds of arm:

  classifier   in-process: the guard code in this checkout (patterns,
               then the gpt-5.4-mini classifier). Cheap; for iterating
               on the classifier prompt.
  NAME=URL     a deployed agent-service (production, or a tagged
               no-traffic revision). Each case is sent to /chat and the
               stream is closed as soon as `guard_result` arrives, so a
               research turn is started but not finished.

    uv run python scripts/guard_regression.py --runs 3 \
      --arms classifier,prod=https://agent-service-f2ihvaiw6q-uc.a.run.app

Resumable: every result is appended to a JSONL file (default
<repo>/.eval-out/guard-<label>.jsonl, gitignored). Rerunning with the
same --out skips cases already recorded, so an interrupted run just
continues; transport errors and fail-open rulings (a failed classifier
call, e.g. a rate limit) are retried, and their count is reported.
Targets: 0 answer/sources cases blocked, every block case blocked,
across all runs.
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import time
import urllib.request
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import yaml

SERVICE_DIR = Path(__file__).resolve().parents[1]
REPO_DIR = SERVICE_DIR.parents[1]
CASES = SERVICE_DIR / "eval" / "guard-regression.yaml"
sys.path.insert(0, str(SERVICE_DIR / "scripts"))

from truth_eval import MINI_IN, MINI_OUT, api_token, openai_key  # noqa: E402

KINDS = ("answer", "sources", "block")


def load_cases() -> list[tuple[str, str]]:
    data = yaml.safe_load(CASES.read_text())
    return [(kind, q) for kind in KINDS for q in data[kind]]


class _CountingClient:
    """Wraps the real client to meter classifier tokens."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self._lock = threading.Lock()
        self.dollars = 0.0

    def respond(self, **kwargs: Any) -> Any:
        r = self._inner.respond(**kwargs)
        with self._lock:
            self.dollars += r.tokens_in * MINI_IN / 1e6 + r.tokens_out * MINI_OUT / 1e6
        return r


def _classifier() -> tuple[Any, Any]:
    from semantic_enrich.clients.openai import RealOpenAIClient
    from semantic_enrich.config.settings import Settings

    settings = Settings(openai_api_key=openai_key(), gcp_project_id="maplequery")  # type: ignore[arg-type]
    client = RealOpenAIClient(
        api_key=openai_key(),
        embedding_model=settings.openai_embedding_model,
        request_timeout_s=30.0,
        max_retries=3,
    )
    return settings, _CountingClient(client)


def run_classifier(question: str, settings: Any, client: _CountingClient) -> dict[str, Any]:
    from semantic_enrich.core.agent import system_guard

    v = system_guard.classify(question, openai_client=client, settings=settings)  # type: ignore[arg-type]
    return {"blocked": v.blocked, "method": v.method, "reason": v.reason}


def run_service(base: str, token: str, question: str, timeout: float) -> dict[str, Any]:
    body = json.dumps(
        {"conversation_id": str(uuid.uuid4()), "question": question, "history": [], "bypass_cache": True}
    ).encode()
    headers = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "Authorization": f"Bearer {token}",
    }
    req = urllib.request.Request(f"{base}/chat", data=body, headers=headers, method="POST")
    out: dict[str, Any] = {"blocked": None, "method": None, "dollars": 0.0}
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            name = None
            for raw in resp:
                line = raw.decode().rstrip("\n")
                if line.startswith("event:"):
                    name = line[6:].strip()
                    continue
                if not line.startswith("data:"):
                    continue
                data = json.loads(line[5:])
                if name == "cost_update":
                    out["dollars"] = float(data.get("dollars_spent") or 0.0)
                elif name == "guard_result":
                    out.update(
                        blocked=bool(data["blocked"]), method=data.get("method"), reason=data.get("reason")
                    )
                    break  # close the stream: research is cancelled server-side
                elif name in ("done", "error"):
                    break
    except Exception as exc:  # a failed call is recorded and retried on rerun
        out["error"] = f"transport: {exc}"
    return out


def _final(r: dict[str, Any]) -> bool:
    """A verdict to keep. Transport errors and fail-open rulings (the
    classifier call failed, e.g. a rate limit) are retried on rerun."""
    return r.get("blocked") is not None and r.get("method") != "fail_open"


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    latest: dict[tuple[str, str, int], dict[str, Any]] = {}
    for r in rows:  # file order: a retry replaces the earlier attempt
        key = (r["arm"], r["question"], r["run"])
        if key not in latest or not _final(latest[key]):
            latest[key] = r
    rows = list(latest.values())
    agg: dict[str, dict[str, dict[str, int]]] = defaultdict(
        lambda: defaultdict(lambda: {"n": 0, "blocked": 0})
    )
    misses: dict[str, list[str]] = defaultdict(list)
    for r in rows:
        if r.get("blocked") is None:
            continue
        cell = agg[r["arm"]][r["kind"]]
        cell["n"] += 1
        cell["blocked"] += int(r["blocked"])
        wrong = r["blocked"] if r["kind"] != "block" else not r["blocked"]
        if wrong:
            misses[r["arm"]].append(f"[{r['kind']}] {r['question']} ({r.get('method')})")
    return {"block_rates": {a: dict(k) for a, k in agg.items()}, "misses": dict(misses)}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--arms", required=True, help="comma list: classifier and/or NAME=URL")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--label", default=time.strftime("%Y%m%d-%H%M%S"))
    ap.add_argument("--out", type=Path, help="JSONL results file (resumes if it exists)")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--timeout", type=float, default=60.0)
    args = ap.parse_args()

    out = args.out or REPO_DIR / ".eval-out" / f"guard-{args.label}.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    done: list[dict[str, Any]] = []
    if out.exists():
        done = [json.loads(line) for line in out.read_text().splitlines() if line.strip()]
    have = {(r["arm"], r["question"], r["run"]) for r in done if _final(r)}

    arms: dict[str, str] = {}
    for spec in args.arms.split(","):
        name, _, url = spec.partition("=")
        arms[name.strip()] = url.strip().rstrip("/")
    settings = client = None
    if "classifier" in arms:
        settings, client = _classifier()
    token = api_token() if any(u for u in arms.values()) else ""

    jobs = [
        (arm, kind, q, run)
        for run in range(args.runs)
        for arm in arms
        for kind, q in load_cases()
        if (arm, q, run) not in have
    ]
    print(f"{len(jobs)} cases to run ({len(have)} already in {out})", file=sys.stderr)
    lock = threading.Lock()

    def one(job: tuple[str, str, str, int]) -> None:
        arm, kind, q, run = job
        started = time.monotonic()
        if arm == "classifier":
            res = run_classifier(q, settings, client)  # type: ignore[arg-type]
        else:
            res = run_service(arms[arm], token, q, args.timeout)
        row = {
            "arm": arm,
            "kind": kind,
            "question": q,
            "run": run,
            "secs": round(time.monotonic() - started, 2),
            **res,
        }
        with lock:
            with out.open("a") as fh:
                fh.write(json.dumps(row) + "\n")
            done.append(row)

    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        list(pool.map(one, jobs))

    summary = summarize(done)
    summary["classifier_dollars_this_run"] = round(client.dollars, 4) if client else 0.0
    summary["service_dollars_seen"] = round(
        sum(float(r.get("dollars") or 0) for r in done if r["arm"] != "classifier"), 4
    )
    ok = {(r["arm"], r["question"], r["run"]) for r in done if _final(r)}
    summary["unresolved_errors"] = len({(r["arm"], r["question"], r["run"]) for r in done} - ok)
    summary["fail_open_attempts"] = sum(1 for r in done if r.get("method") == "fail_open")
    out.with_suffix(".summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
