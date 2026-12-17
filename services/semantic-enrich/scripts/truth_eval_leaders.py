"""truth_eval, with the question grid weighted to the 14 profiled leaders
(the Prime Minister and the 13 premiers).

Same harness, flags, grading and anti-overfit rules as `truth_eval.py`
(fresh random seed every run, recorded in the report). Only the domain
and jurisdiction weights change: about two thirds of non-probe questions
ask about a current premier's or the PM's spending, trips, gifts, votes,
contracts or donations; the rest keep the general grid so a regression
elsewhere still shows.

    uv run python scripts/truth_eval_leaders.py --n 12 \\
        --arms pr-c=https://pr-c---agent-service-f2ihvaiw6q-uc.a.run.app --max-dollars 3
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import truth_eval

LEADER_DOMAINS = [
    "a current premier's or the prime minister's travel, hospitality or office expenses",
    "a current premier's or the prime minister's expenses as an elected member (MP/MLA)",
    "contracts awarded by a premier's or the prime minister's own office or department",
    "how a current premier or the prime minister voted, or bills they sponsored",
    "election contributions received by a current premier or the prime minister (totals, not donors)",
    "gifts, ethics disclosures or conflict-of-interest filings of a current premier or the prime minister",
]

# 2:1 leader-focused vs the general grid.
truth_eval.DOMAINS = LEADER_DOMAINS * 4 + list(truth_eval.DOMAINS)
# Every government has one leader: weight jurisdictions evenly (the base
# grid weights federal x4 because most *data* is federal).
truth_eval.JURISDICTIONS = sorted(set(truth_eval.JURISDICTIONS))

if __name__ == "__main__":
    raise SystemExit(truth_eval.main())
