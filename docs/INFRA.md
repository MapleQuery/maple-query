# Infrastructure

GCP project `maplequery`. Cloud Run (agent-service in `us-central1`;
jobs `facts-load` in `northamerica-northeast1`, `curate-politicians` in
`us-central1`), BigQuery (`raw`, `semantic`, `facts`, `facts_staging`,
`curated`), GCS (`maplequery-raw`, `maplequery-facts`), Secret Manager,
Cloud Scheduler.

## Terraform declares; scripts create

**Terraform has no state backend and has never been applied with state.**
`main.tf` uses the local backend, and no state file exists. Running
`terraform apply` against `maplequery` would try to create every resource
again, and they all already exist. Don't run it.

How infra changes are made:

1. Declare the resource in `infra/terraform/*.tf` and cover it in
   `infra/terraform/tests/*.tftest.hcl`. Tests run in plan mode with no GCP
   calls: `GOOGLE_OAUTH_ACCESS_TOKEN=fake terraform -chdir=infra/terraform test`.
2. Create it with an idempotent script in `infra/scripts/` that creates
   each resource only if it is missing, so running it twice changes
   nothing. Keep the script in step with the `.tf` file.

| Script | Creates | Declared in |
|---|---|---|
| `infra/scripts/apply_stream_b.sh [--build]` | `facts`, `facts_staging`, `facts.*`, `semantic.statcan_cubes`, `gs://maplequery-facts`, SAs, the `facts-load` job and its nightly schedule | `facts.tf` |
| `infra/scripts/apply_stream_c.sh` (`IMAGE=…` adds the job) | the five politician-profile tables, `sa-curate`, IAM, the `curate-politicians` job and its weekly schedule | `curate_politicians.tf`, `curate.tf` |

The older resources (bucket, `raw`, `semantic`, agent-service, CI
identity) predate the scripts. Their `.tf` files describe them, but no
script creates them; change them with targeted `gcloud` / `bq` commands
and update the `.tf` to match.

## Deploys

- **agent-service:** on push to `main`, `.github/workflows/deploy-agent-service.yml`
  runs the tests, builds the image, updates the service, then runs
  `update-traffic --to-latest`. Branch testing on a tagged no-traffic
  revision is covered in [EVAL.md](EVAL.md#testing-a-branch-on-cloud-run).
- **Jobs:** `apply_stream_b.sh --build` (facts-load); for curate, run
  `apply_stream_c.sh` with `IMAGE=` set to an image whose Cloud Build has
  succeeded.
- **Web:** Vercel ([web](services/web.md)).

## Schedules

| Job | When (America/Toronto) | Writes |
|---|---|---|
| `facts-load-nightly` → `facts-load` | daily 06:00 | `facts.*` |
| `curate-politicians-weekly` → `curate-politicians` | Mondays 10:00 | `curated.politicians` … `source_coverage` |

## Neon Postgres (web accounts)

Optional accounts store notebooks, chats and share links in Postgres
([design](design/accounts-postgres.md)). Nothing here is in Terraform:
the database is a Vercel Marketplace resource, and its schema is the
checked-in migrations in `web/db/migrations/`.

| | |
|---|---|
| Resource | Neon project `maplequery-db` (`red-sun-68353564`), created through the Vercel Marketplace and billed there |
| Plan | **Free** ($0, no card). Limits and what happens at them: [design §1](design/accounts-postgres.md#1-neon-free-plan-limits-and-what-happens-at-them) |
| Region | `aws-us-east-1` (no Canadian region exists) |
| Branches | `main` (production and development share it). Test branches are created and deleted per session; see the runbook |
| Compute | autoscaling 0.25–0.25 CU, scale to zero after 5 min (Free default) |
| Restore history | 6 hours |
| Connected to | Vercel project `maple-query`: **Production** and **Development** only. Preview is not connected, so previews have no database and no sign-in |
| Neon Auth | on (Managed Better Auth), schema `neon_auth` on `main`. Settings below |

### Environment variables (injected by the integration)

All server-only. None may be `NEXT_PUBLIC_`; `web/next.config.js` fails
the build if a public variable's name contains `DATABASE`, `PG`,
`POSTGRES` or reads like a secret.

| Variable | Used by |
|---|---|
| `DATABASE_URL` | the app (`web/lib/server/db.ts`), pooled, HTTP driver |
| `DATABASE_URL_UNPOOLED` | `pnpm db:migrate` only (one direct session for the lock and transactions) |
| `NEON_AUTH_BASE_URL` | Neon Auth (`web/lib/server/auth.ts`) |
| `NEON_AUTH_JWKS_URL` | injected; unused (no JWT verification in the app) |
| `NEON_PROJECT_ID` | account deletion (`web/lib/server/neon-admin.ts`), with `NEON_API_KEY` below |
| `PG*`, `POSTGRES_*`, `NEON_DATA_API_URL`, `VITE_NEON_AUTH_URL` | injected but unused |

**Not injected:** `NEON_API_KEY`, a **project-scoped** Neon API key
(name `maplequery-account-delete`, project `red-sun-68353564` only),
added 2026-12-17 to Vercel **Production** only, **Sensitive**. Used
only by `web/lib/server/neon-admin.ts` to delete a Neon Auth user when
an account is deleted (Neon Auth's session API won't). Optional
`NEON_BRANCH_ID` (else the project's default branch). Previews and
local dev don't have it: there, Delete my account removes all the data,
then reports that removing the sign-in didn't finish, and each later
request from that session retries. Rotate it in the Neon console
(Project settings → API keys) and replace the Vercel value.

### Neon Auth settings (branch `main`)

Changed with the Neon CLI (`neon neon-auth … --project-id red-sun-68353564 --branch main`):

| Setting | Value | Why |
|---|---|---|
| Trusted domains | `https://maple-query.vercel.app`; localhost allowed (default) | No preview URLs: sign-in is off on previews |
| Email + password | **disabled** (`config email-password update --enabled false`) | Email one-time codes only; stops password pre-registration of someone else's address |
| Email OTP | on, shared sender `auth@mail.myneon.app` | A custom sender needs a domain we own (later) |
| Google | None: Neon's shared dev client was removed 2026-12-17. Our UI doesn't offer Google (`AUTH_GOOGLE_ENABLED` unset); adding our own client is design §9 step 8 | |

`NEON_AUTH_COOKIE_SECRET` is in Vercel **Production** (Sensitive). It
isn't injected by Neon. For local dev, put your own
(`openssl rand -base64 32`) in `web/.env.local`.

### Cron

`web/vercel.json` runs `GET /api/cron/purge-trash` daily at 08:17 UTC
(Hobby allows one run a day, ±59 min). Vercel sends
`Authorization: Bearer $CRON_SECRET`; `CRON_SECRET` is in Vercel
**Production** only (Sensitive). Crons run only on production
deployments. The route deletes notebooks and chats trashed more than 30
days ago and logs `trash_purged` with counts; a second run deletes
nothing.

### Migrations runbook

Numbered plain-SQL files, `web/db/migrations/NNNN_name.sql`, applied by
`web/scripts/db-migrate.mjs`. Each file is idempotent (`IF NOT EXISTS`;
a structural test enforces it), runs in its own transaction, and is
recorded in `schema_migrations` with its SHA-256. A file that changed
after it was applied **fails the run**; write a new file instead.
Migrations are additive, so the deployed code keeps working.

An operator runs it by hand, **before** merging the PR that needs it.
It never runs in the Vercel build (a preview build would migrate
production from an unmerged branch).

```
cd web
vercel env pull .env.local          # development values; same database as production
pnpm db:migrate                     # applies pending files
pnpm db:migrate                     # again: "nothing to apply"
```

Testing a migration or the repository against a throwaway branch first
(the Neon CLI, already logged in, needs no new credentials):

```
neon branches create --project-id red-sun-68353564 --name test-<topic> --parent main
URL=$(neon connection-string test-<topic> --project-id red-sun-68353564)
DATABASE_URL_UNPOOLED="$URL" pnpm db:migrate
TEST_DATABASE_URL="$URL" pnpm test:db     # files run one at a time (they share the branch)
neon branches delete test-<topic> --project-id red-sun-68353564
```

The Free plan allows 10 branches; delete test branches when done.

Applied so far (to `main`):

| File | Applied | Creates |
|---|---|---|
| `0001_accounts.sql` | 2026-12-17 | `app_users`, `notebooks`, `conversations`, `shares`, `schema_migrations` and their indexes |
