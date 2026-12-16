"""Anti-overfit tripwire: no question truth_eval generated may appear in
the code or prompts. Questions are random per run; pasting one into a
prompt tunes the agent to the test. Reads whatever local reports exist
(none in CI, where this passes trivially)."""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def test_generated_questions_never_land_in_code_or_prompts() -> None:
    questions: set[str] = set()
    for report in (ROOT / "eval" / "reports").glob("truth-*.json"):
        try:
            data = json.loads(report.read_text())
        except (OSError, ValueError):
            continue
        for arm in (data.get("results") or {}).values():
            for row in arm:
                q = _norm(str(row.get("question") or ""))
                if len(q) >= 30:
                    questions.add(q)
    if not questions:
        return
    corpus = " ".join(
        _norm(p.read_text(errors="ignore"))
        for d in (ROOT / "src", ROOT / "agent" / "prompts")
        for p in d.rglob("*")
        if p.is_file() and p.suffix in {".py", ".j2", ".md", ".yaml", ".txt"}
    )
    leaked = sorted(q for q in questions if q in corpus)
    assert not leaked, f"generated eval questions found in code/prompts: {leaked[:3]}"
