"""What a tool result covers, stated by the tool, never by the model.

Every data-returning tool attaches one `Coverage` to its result under the
`"coverage"` key (`result["coverage"] = cov.to_dict()`). The research
loop collects them per turn, and the answer post-pass renders the
completeness line from them (`render_coverage_line`) and decides whether
absolute wording ("none", "total", "all") is allowed (`all_complete`).

The contract is deliberately small and stable: teams that own tools
construct a `Coverage`; nothing downstream reads tool-specific fields.

    Coverage(
        source="open.canada.ca",
        dataset="Proactive Disclosure - Grants and Contributions",
        url="https://open.canada.ca/data/en/dataset/432527ab-...",
        as_of="2026-12-15",
        period_start="2018-04-01",
        period_end="2026-09-30",
        complete=False,
        rows_seen=1000,
        rows_total=48211,
        cap_hit=True,
        note="first 1,000 matching rows only",
    )

`complete` means: the rows this result is computed from are every row
the source holds for the filters asked. A tool that cannot tell says
`complete=False`; the safe default.
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import asdict, dataclass, fields, replace
from typing import Any

COVERAGE_KEY = "coverage"


@dataclass(frozen=True)
class Coverage:
    """One tool result's coverage. All fields except `source` optional."""

    source: str
    dataset: str = ""
    url: str = ""
    # Date the publisher last updated the data, ISO (YYYY-MM-DD) when known.
    as_of: str = ""
    # Period the returned rows span (not the whole table), free-form ISO-ish
    # strings: "2024-01", "2024-25", "2018-04-01".
    period_start: str = ""
    period_end: str = ""
    complete: bool = False
    rows_seen: int | None = None
    rows_total: int | None = None
    # True when a row/page/time cap stopped the read early.
    cap_hit: bool = False
    # One short human sentence on what is excluded, e.g. "contract
    # values awarded, not payments", "2025-26 still being reported".
    note: str = ""
    # How rows were selected when that changes what a figure means, e.g.
    # "selected by economic object code ..." vs "matched words in contract
    # descriptions; not a code-based category". Shown in the coverage line
    # and kept from every read of the same dataset.
    method: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Any) -> Coverage | None:
        """Lenient parse of a tool result's coverage block; None when it
        is missing or unusable. Unknown keys are ignored so a newer tool
        never breaks an older reader."""
        if not isinstance(data, dict):
            return None
        source = data.get("source")
        if not isinstance(source, str) or not source:
            return None
        known = {f.name for f in fields(cls)}
        kwargs: dict[str, Any] = {}
        for key in known:
            if key not in data:
                continue
            value = data[key]
            if key in ("rows_seen", "rows_total"):
                kwargs[key] = int(value) if isinstance(value, int | float) else None
            elif key in ("complete", "cap_hit"):
                kwargs[key] = bool(value)
            else:
                kwargs[key] = "" if value is None else str(value)
        return cls(**kwargs)

    @property
    def period(self) -> str:
        if self.period_start and self.period_end and self.period_start != self.period_end:
            return f"{self.period_start} to {self.period_end}"
        return self.period_start or self.period_end

    def is_complete(self) -> bool:
        """Complete and not capped. A cap hit always wins over a tool's
        own `complete=True` claim."""
        return self.complete and not self.cap_hit


def attach(result: dict[str, Any], coverage: Coverage) -> dict[str, Any]:
    """Put `coverage` on a tool result in place and return the result."""
    result[COVERAGE_KEY] = coverage.to_dict()
    return result


def from_result(result: Any) -> Coverage | None:
    if not isinstance(result, dict):
        return None
    return Coverage.from_dict(result.get(COVERAGE_KEY))


def all_complete(coverages: Iterable[Coverage]) -> bool:
    """True only when there is at least one coverage and every one is
    complete. Gates absolute wording in the answer."""
    items = list(coverages)
    return bool(items) and all(c.is_complete() for c in items)


def _label(c: Coverage) -> str:
    name = c.dataset or c.source
    if c.url:
        return f"[{name}]({c.url})"
    return name


def _describe(c: Coverage) -> str:
    parts: list[str] = [_label(c)]
    if c.period:
        parts.append(c.period)
    if c.as_of:
        parts.append(f"updated {c.as_of}")
    if c.cap_hit and c.rows_seen is not None and c.rows_total is not None:
        parts.append(f"partial: read {c.rows_seen:,} of {c.rows_total:,} rows")
    elif c.cap_hit and c.rows_seen is not None:
        parts.append(f"partial: first {c.rows_seen:,} rows only")
    elif c.cap_hit:
        parts.append("partial read")
    elif not c.complete and c.source not in ("web",):
        parts.append("may be incomplete")
    if c.method:
        parts.append(c.method)
    if c.note:
        parts.append(c.note)
    return ", ".join(parts)


def render_coverage_line(coverages: Iterable[Coverage], *, max_items: int = 4) -> str:
    """The one-line coverage statement appended to an answer. Rendered by
    code from tool metadata; empty when no tool reported coverage.

    De-duplicates on (dataset or source, url) keeping the least complete
    report, so two reads of one table never claim more than the weaker
    of the two."""
    merged: dict[tuple[str, str], Coverage] = {}
    methods: dict[tuple[str, str], list[str]] = {}
    for c in coverages:
        key = (c.dataset or c.source, c.url)
        if c.method and c.method not in methods.setdefault(key, []):
            methods[key].append(c.method)
        prior = merged.get(key)
        if prior is None or (prior.is_complete() and not c.is_complete()):
            merged[key] = c
    # Every selection method used on a dataset is stated, whichever read's
    # other fields are kept: a code-based and a word-match figure from one
    # table must both say how they were drawn.
    merged = {k: replace(c, method="; ".join(methods.get(k, []))) for k, c in merged.items()}
    if not merged:
        return ""
    items = list(merged.values())
    shown = [_describe(c) for c in items[:max_items]]
    more = len(items) - len(shown)
    tail = f"; and {more} more" if more > 0 else ""
    return "Coverage: " + "; ".join(shown) + tail + "."
