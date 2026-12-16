"""The answer post-pass: deterministic truth checks on the final text.

Runs after research, before the answer ships. In order:

1. **Links** (d.5): a link survives only if its URL is on the government
   allowlist AND a tool returned it this turn (an in-app relative link,
   `/datasets/...`, is also kept). Anything else is unlinked to plain
   text (markdown links) or removed (bare URLs). Model memory is never
   a source, so a plausible-looking canada.ca URL the model typed from
   memory is stripped too.
2. **Numbers** (d.4): every significant number in the answer must appear
   in this turn's tool outputs (or the question). Unmatched numbers get
   ONE repair call to the research model; sentences still carrying an
   unmatched number afterwards are dropped.
3. **Absolutes** (d.3): "none" / "no records" / "a total of" / "all" are
   allowed only when every coverage this turn is complete; otherwise
   the repair call is asked to scope them, and "a total of $X" falls
   back to "at least $X" deterministically.
4. **Coverage line** (d.2): rendered by code from the `Coverage` blocks
   tools returned, appended to the answer.

Pure functions, plus `run()` which wires them together around the one
optional repair call.
"""

from __future__ import annotations

import contextlib
import json
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from semantic_enrich.core.coverage import Coverage, all_complete, render_coverage_line
from semantic_enrich.core.gov_domains import is_gov_url

# ── links ──

_MD_LINK = re.compile(r"\[([^\]\n]{1,300})\]\(\s*(<?)([^)\s>]+)\2(?:\s+\"[^\"]*\")?\s*\)")
_BARE_URL = re.compile(r"(?<![(<\[\w/])(https?://[^\s<>()\[\]]+)")


def canon_url(url: str) -> str:
    try:
        parts = urlsplit(url.strip().rstrip(".,;:"))
    except ValueError:
        return url
    host = (parts.hostname or "").lower().removeprefix("www.")
    path = parts.path.rstrip("/")
    query = f"?{parts.query}" if parts.query else ""
    return f"{host}{path}{query}"


def _allowed(url: str, returned: set[str]) -> bool:
    if url.startswith("/") and not url.startswith("//"):
        return True  # in-app link (dataset pages)
    return is_gov_url(url) and canon_url(url) in returned


def strip_links(answer: str, returned_urls: Iterable[str]) -> tuple[str, list[str]]:
    returned = {canon_url(u) for u in returned_urls}
    stripped: list[str] = []

    def md(m: re.Match[str]) -> str:
        url = m.group(3)
        if _allowed(url, returned):
            return m.group(0)
        stripped.append(url)
        return m.group(1)

    out = _MD_LINK.sub(md, answer)

    # Bare URLs outside markdown links: protect kept links first.
    kept: list[str] = []

    def protect(m: re.Match[str]) -> str:
        kept.append(m.group(0))
        return f"\x00{len(kept) - 1}\x00"

    protected = _MD_LINK.sub(protect, out)

    def bare(m: re.Match[str]) -> str:
        url = m.group(1).rstrip(".,;:")
        tail = m.group(1)[len(url) :]
        if _allowed(url, returned):
            return m.group(0)
        stripped.append(url)
        return tail

    protected = _BARE_URL.sub(bare, protected)
    out = re.sub(r"\x00(\d+)\x00", lambda m: kept[int(m.group(1))], protected)
    out = re.sub(r"\(\s*\)", "", out)
    out = re.sub(r"[ \t]{2,}", " ", out)
    return out, stripped


def gov_citations(answer: str) -> list[str]:
    urls = [m.group(3) for m in _MD_LINK.finditer(answer)]
    urls += [m.group(1).rstrip(".,;:") for m in _BARE_URL.finditer(_MD_LINK.sub("", answer))]
    return [u for u in urls if is_gov_url(u)]


def dataset_citations(answer: str) -> list[str]:
    """In-app warehouse dataset links (`/datasets/<package_id>`)."""
    return [m.group(3) for m in _MD_LINK.finditer(answer) if m.group(3).startswith("/datasets/")]


def urls_in(obj: Any) -> set[str]:
    """Every http(s) URL inside a tool result (any nesting, any key,
    including markdown `cite_as` strings)."""
    text = obj if isinstance(obj, str) else json.dumps(obj, default=str)
    found: set[str] = set()
    for m in re.finditer(r"https?://[^\s\"'<>()\[\]\\]+", text):
        found.add(m.group(0).rstrip(".,;:"))
    return found


# ── numbers ──

_MAG = {
    "thousand": 1e3,
    "k": 1e3,
    "million": 1e6,
    "m": 1e6,
    "mm": 1e6,
    "billion": 1e9,
    "b": 1e9,
    "bn": 1e9,
    "trillion": 1e12,
    "t": 1e12,
}
_NUM = re.compile(
    r"(?<![\w.,/-])(?P<dollar>\$\s?)?(?P<num>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
    r"(?:\s?(?P<pct>%|per\s?cent|percent)|\s?(?P<mag>thousand|million|billion|trillion|bn|mm|[kmbt])\b)?"
    r"(?![\w-]|\.\d)",
    re.I,
)
_YEAR = re.compile(r"^(?:18|19|20)\d{2}$")
# Things that look numeric but are identifiers or dates.
_NOISE = re.compile(
    r"\b\d{2}-\d{2}-\d{4}(?:-\d{2})?\b"  # StatCan table ids
    r"|\b\d{4}-\d{2}(?:-\d{2})?\b"  # ISO dates / months
    r"|\b\d{4}-\d{2,4}\b"  # fiscal years 2024-25 / 2024-2025
    r"|\b(?:19|20)\d{2}/\d{2,4}\b"
    r"|\b[A-Z]-\d+\b"  # bill numbers C-5
    r"|\bQ[1-4]\b"
)


@dataclass(frozen=True)
class Num:
    text: str
    value: float
    precision: float  # half a unit in the last shown place, in value units
    pct: bool


def _parse(m: re.Match[str]) -> Num | None:
    raw = m.group("num")
    plain = raw.replace(",", "")
    try:
        value = float(plain)
    except ValueError:
        return None
    decimals = len(plain.split(".")[1]) if "." in plain else 0
    unit = 10.0 ** (-decimals)
    pct = bool(m.group("pct"))
    mag_word = (m.group("mag") or "").lower()
    mag = _MAG.get(mag_word, 1.0)
    if mag_word in ("m", "b", "t", "k") and not m.group("dollar"):
        # "5 m" (metres), "Q3 b"...: a bare letter only scales money.
        mag = 1.0
    has_dollar = bool(m.group("dollar"))
    significant = has_dollar or pct or mag != 1.0 or "," in raw or "." in plain or value >= 100
    if not significant:
        return None
    if not has_dollar and not pct and mag == 1.0 and decimals == 0 and _YEAR.match(plain):
        return None
    return Num(text=m.group(0).strip(), value=value * mag, precision=0.5 * unit * mag, pct=pct)


def answer_numbers(text: str) -> list[Num]:
    clean = _MD_LINK.sub(lambda m: m.group(1), text)
    clean = _BARE_URL.sub(" ", clean)
    clean = _NOISE.sub(" ", clean)
    out: list[Num] = []
    for m in _NUM.finditer(clean):
        n = _parse(m)
        if n is not None:
            out.append(n)
    return out


_CORPUS_NUM = re.compile(r"-?\d[\d,]*\.?\d*(?:[eE][-+]?\d+)?")


def corpus_values(texts: Iterable[str]) -> list[float]:
    """Every number in the tool outputs, with magnitude words applied
    when the text says '$1.2 billion' (web quotes)."""
    values: set[float] = set()
    for t in texts:
        for m in _NUM.finditer(t):
            n = _parse(m)
            with contextlib.suppress(ValueError):
                values.add(float(m.group("num").replace(",", "")))
            if n is not None:
                values.add(n.value)
        for m in _CORPUS_NUM.finditer(t):
            try:
                values.add(float(m.group(0).replace(",", "")))
            except ValueError:
                continue
    return sorted(values)


def supported(n: Num, corpus: list[float]) -> bool:
    tol = max(n.precision * 1.0001, abs(n.value) * 0.005)
    targets = [n.value]
    if n.pct:
        targets.append(n.value / 100.0)
    for target in targets:
        t_tol = tol if target == n.value else tol / 100.0
        for v in corpus:
            if abs(abs(v) - abs(target)) <= t_tol:
                return True
            # Tools sometimes report in thousands/millions (StatCan scalar).
            for scale in (1e3, 1e6, 1e9):
                if abs(abs(v) * scale - abs(target)) <= t_tol:
                    return True
    return False


def unsupported_numbers(answer: str, corpus: list[float]) -> list[Num]:
    return [n for n in answer_numbers(answer) if not supported(n, corpus)]


# ── absolutes ──

_ABSOLUTE = re.compile(
    r"\b(?:no records?|none (?:were|was|are|is|exist)|there (?:were|are|is|was) no|never|"
    r"a total of|in total|totall?ed|all of the|every single|nothing)\b",
    re.I,
)


def has_absolutes(text: str) -> bool:
    return bool(_ABSOLUTE.search(_MD_LINK.sub(lambda m: m.group(1), text)))


def scope_totals(text: str) -> tuple[str, int]:
    """Deterministic fallback when coverage is partial: "a total of $X"
    becomes "at least $X". Only the unambiguous pattern is rewritten."""
    out, n = re.subn(r"\ba total of (\$?\s?\d)", r"at least \1", text, flags=re.I)
    return out, n


# ── sentences ──

_SENT_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[A-Z$*_(\[])")


def drop_sentences_with(text: str, bad: list[Num]) -> tuple[str, int]:
    """Remove each sentence (or table row / bullet line) that carries an
    unsupported number. Returns the text and how many were dropped."""
    if not bad:
        return text, 0
    bad_texts = {b.text for b in bad}
    dropped = 0
    lines_out: list[str] = []
    for line in text.split("\n"):
        stripped = line.strip()
        is_row = (
            stripped.startswith("|") or stripped.startswith(("- ", "* ")) or re.match(r"^\d+\.\s", stripped)
        )
        if is_row:
            if any(n.text in bad_texts for n in answer_numbers(line)):
                dropped += 1
                continue
            lines_out.append(line)
            continue
        parts = _SENT_SPLIT.split(line)
        kept = []
        for part in parts:
            if any(n.text in bad_texts for n in answer_numbers(part)):
                dropped += 1
                continue
            kept.append(part)
        lines_out.append(" ".join(kept))
    out = "\n".join(lines_out)
    out = re.sub(r"\n{3,}", "\n\n", out).strip()
    return out, dropped


# ── the pass ──

RepairFn = Callable[[str], str | None]


@dataclass
class CheckResult:
    text: str
    links_stripped: list[str] = field(default_factory=list)
    unsupported: list[str] = field(default_factory=list)
    repaired: bool = False
    sentences_dropped: int = 0
    absolutes_scoped: int = 0
    coverage_line: str = ""
    citations: int = 0


def repair_prompt(bad: list[Num], absolutes: bool) -> str:
    parts = ["Revise your previous answer before it is shown to the user."]
    if bad:
        listed = ", ".join(sorted({b.text for b in bad}))
        parts.append(
            f"These figures do not appear in any tool result from this turn: {listed}. "
            "Replace each with the exact figure from a tool result, compute it with "
            "`calculate`-style arithmetic you can show from tool values, or remove it."
        )
    if absolutes:
        parts.append(
            "The data you read is partial or period-limited, so do not say 'none', 'no "
            "records', 'never', 'all' or 'a total of' about the world: scope each such "
            "statement to the source and period read (e.g. 'no record in <dataset> for "
            "<period>', 'at least')."
        )
    parts.append(
        "Do not call tools. Do not add new facts. Keep the same links. Reply with the full "
        "revised answer only."
    )
    return " ".join(parts)


def run(
    answer: str,
    *,
    question: str,
    tool_texts: list[str],
    returned_urls: Iterable[str],
    coverages: list[Coverage],
    repair: RepairFn | None,
    numeric_check: bool = True,
) -> CheckResult:
    returned = set(returned_urls)
    text, stripped = strip_links(answer, returned)
    corpus = corpus_values([*tool_texts, question])
    complete = all_complete(coverages)
    bad = unsupported_numbers(text, corpus) if numeric_check else []
    absolutes = bool(coverages) and not complete and has_absolutes(text)
    result = CheckResult(text=text, links_stripped=stripped)
    if (bad or absolutes) and repair is not None:
        revised = repair(repair_prompt(bad, absolutes))
        if revised and revised.strip():
            result.repaired = True
            text, more = strip_links(revised, returned)
            result.links_stripped.extend(more)
            bad = unsupported_numbers(text, corpus) if numeric_check else []
    result.unsupported = sorted({b.text for b in bad})
    if bad:
        candidate, dropped = drop_sentences_with(text, bad)
        if candidate.strip():
            text, result.sentences_dropped = candidate, dropped
    if coverages and not complete:
        text, n = scope_totals(text)
        result.absolutes_scoped = n
    result.coverage_line = render_coverage_line(
        c for c in coverages if (c.url and is_gov_url(c.url)) or not c.url
    )
    if result.coverage_line:
        text = text.rstrip() + "\n\n_" + result.coverage_line + "_"
    result.citations = len(gov_citations(text))
    result.text = text
    return result
