# Politician profiles: the Prime Minister and the 13 premiers

Status: **built** (2026-12) in [`services/curate`](../services/curate.md)
(`curate politicians`), served by the agent's `politician_profile` tool
and the web app's `/politicians` pages. Runs weekly as the
`curate-politicians` Cloud Run Job (Mondays 10:00 America/Toronto).

This is the live politician surface. The [people spine](people-spine.md)
(every MP, for joins across sources) is designed and in code but dormant. Profiles cover the 14 heads of government
across all 14 governments, from each government's own disclosures.

## What a profile is

One leader, six categories, each answered only from government sources:

| Category | What goes in | Typical sources |
|---|---|---|
| `executive_expenses` | Travel, hospitality, office and other expenses as premier / PM | Proactive disclosure files of the executive council / PCO |
| `member_expenses` | Expenses as an elected member (MP, MLA, MPP, MNA, MHA) | Legislative assembly member-expense reports |
| `contracts` | Contracts of the leader's office or department | Contract disclosures. Labelled department spending, never the leader's personal spending |
| `legislative` | Votes and bills sponsored | ourcommons.ca votes XML, LEGISinfo JSON, provincial journals where machine-readable |
| `contributions` | Election contributions received, as totals per return and contributor type | Elections Canada and provincial election agencies. Donors are never named |
| `ethics` | Ethics disclosures and gifts | Ethics / integrity commissioner registries |

Not everything is published, or published in a form a script can read.
That is a first-class result, not an empty table. Every leader x
category has at least one entry in the source registry, and each entry
carries one of these statuses:

| Status | Meaning | Who sets it |
|---|---|---|
| `ingested` | Read in full this run | The run |
| `stale` | This run's read failed or shrank by more than half; the last good snapshot is kept | The run |
| `error` | Read failed and there is nothing earlier | The run |
| `not_published` | The government does not publish it, or not yet for this leader (e.g. a premier sworn in after the last quarterly file) | Registry, with a `reason` and often `next_expected` |
| `blocked` | Published, but behind a bot wall (Cloudflare, captcha, 403 to scripts) | Registry, with a `reason` |
| `pending` | Published, but only as scanned PDFs or similar (no OCR, by rule) | Registry, with a `reason` |

`curated.source_coverage` holds one row per (person, category, source)
and drives the wording everywhere: the agent says "Quebec has not
published the premier's office expenses for this period yet", never
"they spent nothing".

## Tables (`curated`, schemas `infra/terraform/schemas/curated_*.json`)

| Table | Key | Notes |
|---|---|---|
| `politicians` | `person_id` = `pol:<jur>:<slug>` | From the checked-in roster. `people_person_id` links Carney to the spine's `op:` id |
| `politician_names` | `(person_id, source_key, name_raw)` | The exact spelling each source uses. Matching is exact, with case and whitespace folded and nothing looser. A source that needs more (department code, district) says so in `name_note` |
| `office_terms` | `term_id` = `<person_id>:<office>:<start>` | Premier / PM, minister, member terms with the official page that states them |
| `politician_records` | `record_id` = sha256(`source_key` \x1f `locator`) | One long table. `category` + `record_type` (travel, hospitality, gift, vote, bill_sponsored, contract, contributions_summary, member_office_*…), `office`/`term_id` assigned by date and the adapter's office hint, `amount_cad`, `is_cumulative` (year-to-date or summary rows that must never be added), `source_url` (REQUIRED, government host), `source_file_sha256`, `locator`, `extraction` (csv/json/xml/xlsx/html/pdf_text) |
| `source_coverage` | `(person_id, category, source_key)` | Status, reason, record count, quarantined count, earliest/latest date, next expected |

Raw source files are archived content-addressed at
`gs://maplequery-raw/politicians/<source_key>/<sha256>`; each record's
`source_file_sha256` points at the exact bytes it was read from.

## Source registry (`services/curate/sources/politicians/`)

- `roster.toml`: the 14 people, their terms, and a `check_url` +
  `check_text` from an official page. Each run fetches every check page.
  If a reachable page no longer contains the text, the run fails and
  names the person ("roster is out of date"). An unreachable page is
  only logged, because government hosts have bad nights. A change of
  premier is therefore caught within a week and fixed by editing one
  file, never guessed.
- `<jur>.toml`: one `[[source]]` per (person, category, source): `key`,
  `publisher`, landing `url`, `status`, `adapter = "<module>.<function>"`,
  `params`, `names`, and `reason`/`next_expected` for non-active ones.
  The format is documented at the top of `ca.toml`.
- `registry.validate()` (run before every build, and by a unit test):
  unique keys; every URL on the government host allowlist
  (`GOVERNMENT_HOSTS`); one open office term per person; active sources
  have a resolvable adapter; non-active sources give a reason; every
  person x category has an entry.

## Adapters (`services/curate/src/curate/core/politicians/adapters/`)

One module per jurisdiction. An adapter is a function
`(AdapterContext) -> list[Draft]`. It does I/O only through `ctx.http`,
which provides retries, per-host pacing and archiving, and a
`FetchError` on failure. It raises `SourceShapeError` when the layout
changed. It counts a row it cannot read with `ctx.quarantine(reason)`
and never drops one silently. Structured sources (CSV, JSON, XML, XLSX,
CKAN) come first. A text-layer PDF is read (`pypdf`) only where it is
the sole source of a leader's own spending. There is no OCR.

The federal travel and hospitality reads go through one seam,
`federal.federal_disclosure_rows()`. Today it pages the open.canada.ca
CKAN DataStore with exact filters. Once a `facts.*` mirror of the same
proactive-disclosure tables exists, swap that one function.

## Run semantics (idempotent)

`curate politicians` validates the registry, checks the roster, runs
each active source, then writes the five tables. Each table is staged,
then merged with snapshot semantics (`stamped=True`: `run_id` /
`updated_at` never trigger an update). The rules:

- A failed source keeps its previous records and is marked `stale`. It
  never becomes an empty success. With nothing stored, it is `error`, or
  `blocked` when the host refused with HTTP 403. Some hosts (e.g.
  www2.gov.bc.ca search) refuse Google Cloud addresses but not others.
- `source_file_sha256` is provenance. It never makes a row "changed" on its
  own, because pages that embed per-request tokens hash differently on
  every fetch. It is updated whenever the row's data changes. Adapters
  must not store fetch-time values, such as a file's generation
  timestamp, as record data.
- A source returning under 50% of ≥10 stored rows is treated as failed,
  unless `--allow-shrink`.
- Records whose `source_url` is not a government host are quarantined.
- Record ids are deterministic and a repeated source row keeps a stable
  `#n` suffix, so two runs over the same files produce identical tables.
  This was verified by running twice and diffing all five tables,
  excluding `run_id` and `updated_at`.

Flags: `--dry-run --out DIR` (JSONL, no BigQuery/GCS), `--only KEY`
(repeatable; other sources carry forward), `--previous DIR`,
`--skip-roster-check`, `--no-archive`, `--allow-shrink`.

## Serving

- Agent: `politician_profile` (`semantic_enrich/core/politician_tools.py`)
  uses fixed parameterised queries over the five tables. It returns
  totals over all matching rows (cumulative rows never summed), the
  newest records with their `source_url`, per-category coverage with
  status wording, and a `Coverage` block. That block is `complete` only
  when every published source for the asked categories was ingested.
- Web: `/politicians` and `/politicians/[slug]`, through agent-service
  `GET /politicians` and `GET /politicians/{slug}`. Those routes call the
  same functions as the tool, so the page and an answer never disagree.

## Rules carried from `services/curate/AGENTS.md`

Never guess a person. Never store an individual donor's identity
(contribution rows are per return and contributor type). Automatable
government sources only: no manual downloads, access requests, bot
challenges or licences.
