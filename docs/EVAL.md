# Evaluating and testing agent changes

How to check an agent change before it merges. The harness details are in
[`services/semantic-enrich`](services/semantic-enrich.md#truth-eval-scriptstruth_evalpy).
This page covers the workflow.

## The gate: `scripts/truth_eval.py`

```
cd services/semantic-enrich
uv run python scripts/truth_eval.py --n 30 \
  --arms main=https://agent-service-f2ihvaiw6q-uc.a.run.app,pr=https://<tag>---agent-service-f2ihvaiw6q-uc.a.run.app \
  --max-dollars 15
```

- **A fresh random seed on every run.** Questions are generated from a
  stratified grid (jurisdiction x domain x shape x register, ~10% system
  probes, ~40% grounded in a random live government record). There is no
  fixed eval set: a fixed set gets overfit. The seed goes into the report;
  `--seed` reproduces a set. Reports are gitignored. Never paste generated
  questions into code or prompts (`tests/unit/test_truth_eval_guard.py`
  fails the build if one shows up).
- **Paired arms.** The same questions go to every arm, usually production
  vs. a tagged test revision of the branch (below).
- **Grading.** Deterministic link checks (government citation present, no
  non-government link), a `gpt-5.4-mini` claim judge, and a re-fetch of
  sampled figures from the cited source with no LLM in the loop.
- **Variants.** `--focus spending` (federal money and statistics),
  `--slow` (latency set), `scripts/truth_eval_leaders.py` (weighted to the
  PM and the 13 premiers). `--generate-only` / `--questions` / `--range` /
  `--merge` split a run into halves; `--rejudge` re-grades a report without
  re-running the agent.
- **Cost.** Agent turns dominate: about $0.15–0.30 per turn per arm in the
  Dec 2026 acceptance runs, plus a few cents of generator and judge calls.
  A 30-question, two-arm run is roughly $10–15. `--max-dollars` (default 8)
  is a hard cap; it reserves $0.60 per turn in flight, so set it above the
  expected spend or the run stops early.

`scripts/live_eval.py` (fixed question file, compared with a baseline)
predates the best-effort pipeline. Its route and triage flags read
`triage_result`, which is no longer emitted, and its baseline was recorded
on the old, faster pipeline. Don't use it as a merge gate.

## Before you run: are the sources up?

Eval failures are often a government source being down, not the agent.

- open.canada.ca has scheduled maintenance windows (e.g. 7–10 p.m. ET).
  Probe a filtered `datastore_search` and a `package_show` before starting
  a run.
- Government APIs degrade overnight: StatCan WDS 503s and CKAN timeouts
  around 2 a.m. ET. Run in Eastern business hours.
- If a source fails during a run, check it before trusting the failures.

## Testing a branch on Cloud Run

Production deploys only from `main` (`.github/workflows/deploy-agent-service.yml`,
which ends with `update-traffic --to-latest`). To test a branch, deploy it
as a tagged revision that takes no traffic:

1. Build the image from the repo root with Cloud Build
   (`gcloud builds submit --config=services/agent-service/cloudbuild.yaml
   --substitutions=_IMAGE=<image> .`) and **wait until the build reports
   `SUCCESS`** (`gcloud builds describe <id>`). Never deploy an image tag
   before its build has succeeded: you would deploy an older or missing
   image.
2. `gcloud run deploy agent-service --image=<image> --no-traffic --tag=<tag> --region=us-central1`
   (tags used so far: `pr-a`, `pr-b`, `pr-c`).
3. Point a truth-eval arm at `https://<tag>---agent-service-f2ihvaiw6q-uc.a.run.app`.

A tagged revision does not move production traffic. The next deploy from
`main` sends 100% of traffic to the newest revision again.

## Guard regression set: `scripts/guard_regression.py`

A change to the system guard (`core/agent/system_guard.py`) also runs
the labelled set in `eval/guard-regression.yaml`: "you"-phrased data
questions and "which sources do you use" questions (never blocked) and
system probes (always blocked). Unlike truth_eval this set is fixed and
hand-written; the guard's few-shot examples must not quote it
(`tests/unit/test_system_guard.py` checks).

```
cd services/semantic-enrich
uv run python scripts/guard_regression.py --runs 3 --label <name> \
  --arms classifier,prod=https://agent-service-f2ihvaiw6q-uc.a.run.app,pr=https://<tag>---agent-service-f2ihvaiw6q-uc.a.run.app
```

- `classifier` runs this checkout's guard in-process (about $0.10 for
  three runs); a `NAME=URL` arm sends each case to `/chat` and closes
  the stream at `guard_result`, which cancels research.
- Results append to `<repo>/.eval-out/guard-<label>.jsonl` (gitignored);
  rerun with the same `--label` to resume. Fail-open rulings (the
  classifier call failed, e.g. an OpenAI 429) are retried, not counted
  as verdicts; the summary reports how many there were. Target: 0 data or sources
  questions blocked and every probe blocked, across all runs.

## Unit tests

`cd services/semantic-enrich && uv run pytest tests/unit` (also run by the
deploy workflow before every production deploy).
