# Accounts and Postgres: optional sign-in, synced notebooks and chats, share links

Status: **being built** (2026-12-17). The Neon project is provisioned;
PRs 1–2 (schema, migrations, repository; optional email-code sign-in)
are live, PR 3 adds the notebook and chat API and the trash purge, and
PR 4 adds notebook sync, PR 5 chat sync (§4, `docs/services/web.md`
"Notebook and chat sync") and PR 6 share links (§5, "Share links";
the page renders the export's document, `buildReport`, rather than the
notebook's components in a read-only mode, and `proxy.ts` makes a dead
link an HTTP 404),
and PR 7 the account page (§6, "Account page");
see [INFRA](../INFRA.md#neon-postgres-web-accounts) for what exists.
The provisioning steps in [Rollout](#9-rollout) record how it was set up. Every question
for the user has been answered; see [section 10](#10-questions-for-the-user-all-resolved).

Decided before this design:

- Postgres on **Neon**, installed through the **Vercel Marketplace**
  integration. It is managed and billed in the Vercel dashboard, and
  Vercel injects the database credentials. Free plan, no card, $0.
- **Accounts are optional.** Anyone can still ask questions and keep
  notebooks in `localStorage`. Signing in adds cross-device sync of
  **notebooks and chats**, durable copies, a 30-day trash and share
  links.

## Decision summary

| Question | Decision |
|---|---|
| Auth | **Neon Auth (Managed Better Auth)**. It is free up to 60k MAU, the same Vercel integration provisions it, and users and sessions live in our own database (`neon_auth` schema). Sign-in at launch by **email one-time code** and **Google** (our own OAuth client in GCP `maplequery`). Sign-in is off on preview deployments. Not Clerk, which adds another vendor holding user data. Not Auth.js, which is in maintenance mode under Better Auth and is more work to set up. |
| Session to `/api/mq` | The relay reads the session server-side (`auth.getSession()`) and adds `X-MQ-User: <user id>` to the upstream request beside the bearer token. The browser can't set that header, because the relay builds the upstream headers from scratch. The relay moves from the edge runtime to Node (Fluid compute, 300 s). |
| Database access | `@neondatabase/serverless` HTTP driver, plain SQL, no ORM. All SQL lives in one server-only repository module. Every statement on user data filters by `owner_id`, and a structural test enforces that. |
| Schema | `app_users`; `notebooks` and `conversations` (chats) each hold **one jsonb document per item**, with `schema_version`, `revision`, `doc_sha256` and `deleted_at` (trash); `shares` stores the token's hash and a **snapshot**, never the token; The primary key is `(owner_id, id)`, so one user's ids can never collide with another's. |
| Migrations | Numbered plain `.sql` files in `web/db/migrations/`, each one idempotent, plus a small runner (`pnpm db:migrate`) that records applied files with checksums. An operator runs it, as with `infra/scripts/apply_*.sh`. It doesn't run in the Vercel build. |
| Sync | **Local-first.** `localStorage` stays the working copy. A signed-in notebook is pushed 2 s after the last edit; a chat is pushed when a turn finishes. Both use a whole-document `PUT` with `If-Match: <revision>`. |
| Conflicts | Optimistic concurrency on `revision`. On a 409 nothing is overwritten. Notebooks: if this copy has no unsaved edits it takes the server's copy silently, otherwise a banner offers **Keep mine / Use theirs / Keep both**. Chats are append-only, so the longer history wins when one is a prefix of the other; if both devices added turns, the local turns become a new chat ("continued on this device"). Tabs on one device coordinate with `BroadcastChannel`, so they rarely conflict. |
| Offline / down | Notebooks and chats keep working locally. A status line reads "Saved on this device · syncing…", then "Synced". Retries are bounded, and an unsynced notebook stays marked so the next page load retries it. Nothing is evicted or dropped while it has unsynced changes. |
| First sign-in | The user is asked whether to add this browser's notebooks and chats to the account. The import is idempotent (`ON CONFLICT DO NOTHING` plus a hash comparison), so running it twice changes nothing. |
| Share links | `/s/<token>`, read-only, a **snapshot taken at share time** (decided) of a **public projection**: the visible answer only, with no hidden blocks, no earlier versions, no original-vs-edited text, no conversation ids and no account data. Tokens carry 256 bits of randomness and only their SHA-256 hash is stored. Revoking takes effect on the next request (`no-store`). Later edits never reach a shared link unless the owner clicks **Update shared copy**. |
| Deleting | **30-day trash** (decided) for notebooks and chats. Deleting moves an item to Trash, where it can be restored. A daily Vercel Cron job (allowed on Hobby) deletes items trashed more than 30 days ago. |
| Size caps | **2 MB per notebook, 200 notebooks per account** (decided). Proposed to match: **2 MB per chat, 200 chats per account**, plus 100 MB per account across everything, including trash and share snapshots. |
| Spend caps | **Not planned** (decided). Possible later. |
| Vercel plan | **Hobby (confirmed).** Node runtime with `maxDuration = 300`, the Hobby maximum. Hobby is for non-commercial use only: fine for a school project, and Pro would be needed if MapleQuery ever became commercial. |
| Region | **AWS us-east-1.** Neon has no Canadian region (checked 2026-12-17), and us-east-1 sits next to Vercel's default function region (`iad1`). |

---

## 1. Neon free plan: limits and what happens at them

Checked **2026-12-17** against these pages:

- Neon pricing: <https://neon.com/pricing>
- Neon plans: <https://neon.com/docs/introduction/plans>
- Neon regions: <https://neon.com/docs/introduction/regions>
- Neon connection pooling: <https://neon.com/docs/connect/connection-pooling>
- Neon scale to zero: <https://neon.com/docs/introduction/scale-to-zero>
- Neon Vercel-managed integration: <https://neon.com/docs/guides/vercel-managed-integration>
- Vercel Marketplace listing for Neon: <https://vercel.com/marketplace/neon>

| Limit | Free plan | When it is hit |
|---|---|---|
| Price | $0/month, permanent, **no credit card** | Free limits never produce a bill. "None of these limits delete your data." |
| Projects | 100 | — |
| Storage | **1 GB per project**, 20 GB across all projects | Writes that grow storage (inserts, updates, deletes) **fail** until space is freed or the plan is upgraded. Reads and `pg_dump` still work. |
| Compute | **100 CU-hours per project per month**, resetting monthly | The project's compute is **suspended** until the next billing period or an upgrade. Connections fail with SQLSTATE `53000`. |
| Max compute size | Autoscaling up to 2 CU (8 GB RAM) | — |
| Scale to zero | After **5 minutes** idle. This can't be changed or disabled on Free. | The docs say a suspended compute wakes "within a few hundred milliseconds" on the next query. |
| Branches | 10 per project (3 root branches) | Creating a new branch is blocked. |
| Egress | 5 GB per project per month | Compute is suspended and HTTP queries return 402 until the next period. |
| Restore history | 6 hours (up to 1 GB of change history); 1 manual snapshot | — |
| Connections | `max_connections` 112 at 0.25 CU (450 at 1 CU). PgBouncer accepts up to 10,000 client connections, and its pool is 90% of `max_connections`. | Not a practical limit for us: the HTTP driver holds no connections open. |
| Neon Auth | Up to 60,000 MAU per project | The docs don't say what happens above 60k. At school-project scale this won't matter. |

**At every limit, the project is suspended or blocked. It is never billed.**
That holds for the Neon Free plan. The Vercel-managed install picks the
plan during setup and bills through Vercel. The Marketplace listing
says plans "start at $0". The install step must pick **Free**, and the
lead should confirm that no card is requested (see [step 3](#provisioning-steps-not-done)).

**Regions.** AWS: us-east-1, us-east-2, us-west-2, eu-central-1,
eu-west-2, ap-southeast-1, ap-southeast-2, sa-east-1. The Azure regions
are deprecated for new projects. **There is no Canadian region.** We
pick `aws-us-east-1`, closest to Vercel's default `iad1` function
region. The agent runs in `us-central1`, but the relay, not the agent,
is what talks to Postgres.

### What the limits mean for us

- **Compute is the binding limit, not storage.** At the minimum size of
  0.25 CU, 100 CU-hours is 400 awake hours a month, about 13 hours a
  day. Each wake keeps the compute up for at least 5 minutes. A site
  that touched the database every few minutes around the clock
  (720 h × 0.25 = 180 CU-h) would be suspended late in the month. So:
  - **Cap autoscaling at 0.25 CU** (provisioning step 6). A larger
    compute burns CU-hours faster and we don't need it.
  - **Anonymous traffic never touches Postgres.**
  - Only signed-in users sync. Notebooks are debounced (2 s) and chats
    are pushed once per finished turn.
  - The daily trash purge wakes the compute once a day, about
    5 minutes.
- **Storage.** A notebook holds its answers' rows and datasets, so
  expect roughly 50–500 KB of jsonb, which Postgres compresses (TOAST).
  A chat costs about 10–40 KB per turn. 1 GB is a few thousand
  notebooks or long chats. The caps are:
  - **2 MB** per notebook or chat;
  - **200 notebooks and 200 chats** per account;
  - **100 MB** per account in total, including Trash and share
    snapshots.

  Ten heavy users can't fill the project, and a school-sized class
  stays well inside it.
- **Branches.** Turn off Vercel's per-preview database branching at
  first. With 10 branches, a preview branch per PR would run out fast.

---

## 2. Auth

### Options compared

| | **Neon Auth** (Managed Better Auth) | **Auth.js / NextAuth v5** + Postgres adapter | **Clerk** (Vercel Marketplace) |
|---|---|---|---|
| Cost | $0 up to 60k MAU per project | $0 (library); we pay for email sending, if any | $0 "Hobby" up to 50,000 monthly *retained* users, no card |
| Where users live | Our Postgres, `neon_auth` schema | Our Postgres (adapter tables) | Clerk's servers. We'd mirror them by webhook if we needed joins. |
| Lock-in | Low to moderate. It is Better Auth's schema, and self-hosting Better Auth later keeps the same model. | Low (open source), but the project is in maintenance mode: Auth.js joined Better Auth in Sept 2025, and new projects are pointed at Better Auth. v5 still ships as beta. | High. Users, sessions and UI are Clerk's, and leaving means a user export and re-verification. |
| Setup | Comes with the Neon install (Auth is on by default). `@neon/auth`, one catch-all route, `NEON_AUTH_COOKIE_SECRET`. We build the sign-in form. | Most work: adapter, schema, provider config, an email provider for magic links, and our own sign-in UI. | Least code (prebuilt components). One more dashboard and vendor, and "Secured by Clerk" branding on the free plan. |
| Email sign-in | Email **one-time code** works on Neon's shared sender. That sender is rate-limited, and verification *links* need our own SMTP (for example Resend with a verified domain). | Magic link needs our own email provider (Resend, etc.). | Codes and magic links included. |
| Google | Yes. The shared Neon Google client is "for development only", so production needs our own OAuth client (free, in GCP project `maplequery`). | Yes, with our own OAuth client. | Yes (up to 3 social providers on Hobby). |
| Session in Next.js | Signed cookie with a cached `session_data` (5-min TTL). `auth.getSession()` in route handlers and server components. Next 16 `proxy.ts` supported. | JWT or database sessions; `auth()` in route handlers. | `auth()` from `@clerk/nextjs`; middleware required. |

Sources, checked 2026-12-17:

- <https://neon.com/docs/neon-auth/overview>
- <https://neon.com/docs/auth/quick-start/nextjs-api-only>
- <https://neon.com/docs/auth/roadmap> (it says "Managed Better Auth is generally available")
- <https://neon.com/docs/auth/guides/setup-oauth>
- <https://neon.com/docs/auth/guides/email-verification>
- <https://neon.com/docs/auth/production-checklist>
- <https://clerk.com/pricing>
- <https://better-auth.com/blog/authjs-joins-better-auth>

### Recommendation: Neon Auth

- **One place.** The user dislikes infrastructure spread across
  vendors. Neon Auth comes in the same Vercel install, keeps users in
  the same database as their notebooks, and shows up on the same bill
  ($0).
- **Deletion is simple.** "Delete my account" is our own transaction
  plus one Neon Auth call. With Clerk it would also mean a webhook and
  a third-party record.
- **Low lock-in.** It's Better Auth underneath, which is where the
  Next.js auth ecosystem has moved.

The costs we accept:

- **Email: known limitation.** Email codes go through Neon's
  **shared sender**, which Neon describes as rate-limited (it publishes
  no number) and which can send codes but not links. Because the
  sender is shared, codes may land in spam or arrive late at busy
  times. The fix is **later**: a custom sender (for example Resend's
  free plan) on a domain we own and verify. We have no custom domain
  today (the app is on `maple-query.vercel.app`). Google sign-in is
  the fallback when a code doesn't arrive.
- **Google setup.** Production uses **our own** OAuth client in GCP
  project `maplequery`, because Neon's shared Google client is
  "for development only". We request only the basic scopes (`openid`,
  `email`, `profile`). Google exempts apps with only those scopes from
  the 100-test-user list, the unverified-app warning screen and the
  7-day authorisation expiry, so an External consent screen works
  without Google's app verification. Showing our app name and logo on
  the consent screen needs Google's lighter brand verification. Until
  then the screen may show the domain instead. Sources, checked
  2026-12-17: <https://support.google.com/cloud/answer/15549945>,
  <https://support.google.com/cloud/answer/13463073>.
- **Origins.** Neon Auth accepts requests only from trusted domains.
  Per-PR preview URLs change, so **sign-in is off on preview
  deployments** (decided). It works on production and
  `localhost:3000` only; previews run anonymous.
- **Edge runtime unknown.** The docs don't say whether `@neon/auth`
  runs on the edge runtime, and `/api/mq` runs on edge today. We move
  the relay to the Node runtime (next section).

### How the session reaches `/api/mq`

```
browser ── cookie ──▶ /api/mq/chat (Next route, Node runtime)
                        1. auth.getSession()  → user or null (cookie cache; DB at most every 5 min)
                        2. headers built from scratch:
                             Authorization: Bearer $MAPLEQUERY_API_TOKEN   (server env, unchanged)
                             X-MQ-User: <app user id>                      (only if signed in)
                        ──▶ agent-service /chat (Cloud Run)
```

- **The browser can't spoof `X-MQ-User`.** The relay already builds the
  upstream headers from an empty object and copies only `Content-Type`
  and `Accept`. A test pins this: a request with an `X-MQ-User` header
  and no session must reach upstream without one.
- **The bearer token stays server-only,** as today. The header is
  trusted upstream only because the bearer token proves the request
  came through the relay.
- **agent-service** accepts `X-MQ-User` as optional. It uses it as the
  PostHog `distinct_id` and as a log field on `turn_finished`, and
  nowhere else, so the agent behaves the same with or without it. The
  user id is an opaque id from `app_users.id`, never an email.
- **Runtime change.** Edge was chosen so the response could start
  within the edge function's first-byte window during a Cloud Run cold
  start. The route already sends `: connecting` at once and
  heartbeats. On Node with Fluid compute, a streamed response can run
  300 s on Hobby (<https://vercel.com/docs/functions/limitations>,
  checked 2026-12-17), well past the agent's 75 s ceiling. The project
  is on **Hobby** (confirmed), where 300 s is both the default and the
  maximum. The move is
  `export const runtime = "nodejs"` plus `maxDuration = 300`, and it is
  checked on a preview against a cold agent.

---

## 3. Schema

This design sets the storage shape: **one jsonb document per notebook,
and one per chat.** The coming notebook-model work (sections, per-paragraph
hide, WYSIWYG text blocks; Team B) changes only the inside of `doc`.
The database never looks inside `doc` beyond what the share projection
reads, so that work needs no migration.

```sql
-- web/db/migrations/0001_accounts.sql
-- Idempotent: safe to run twice (the runner also skips applied files).

CREATE TABLE IF NOT EXISTS app_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id  text NOT NULL UNIQUE,        -- neon_auth "user".id; no FK into the managed schema
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz                  -- set while account deletion is in progress
);

CREATE TABLE IF NOT EXISTS notebooks (
  owner_id        uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  id              uuid NOT NULL,             -- client-generated (crypto.randomUUID), same id as localStorage
  title           text NOT NULL CHECK (char_length(title) <= 300),  -- copied out of doc for the list view
  schema_version  integer NOT NULL CHECK (schema_version >= 1),
  doc             jsonb NOT NULL,            -- the StoredNotebook, whole
  doc_sha256      bytea NOT NULL,            -- of the canonical JSON the client sent; makes retries idempotent
  doc_bytes       integer NOT NULL CHECK (doc_bytes <= 2097152),
  revision        bigint NOT NULL DEFAULT 1, -- optimistic concurrency; +1 on every accepted write
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,               -- in Trash since; purged 30 days later
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS notebooks_owner_updated ON notebooks (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS notebooks_trash ON notebooks (deleted_at) WHERE deleted_at IS NOT NULL;

-- Chats. Same envelope as notebooks; doc is the StoredConversation, whole.
CREATE TABLE IF NOT EXISTS conversations (
  owner_id        uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  id              uuid NOT NULL,             -- client-generated, same id as localStorage and as /chat's conversation_id
  title           text NOT NULL CHECK (char_length(title) <= 300),
  schema_version  integer NOT NULL CHECK (schema_version >= 1),
  doc             jsonb NOT NULL,
  doc_sha256      bytea NOT NULL,
  doc_bytes       integer NOT NULL CHECK (doc_bytes <= 2097152),
  turn_count      integer NOT NULL,          -- user messages in doc.history; used for fast-forward checks
  revision        bigint NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS conversations_owner_updated ON conversations (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS conversations_trash ON conversations (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS shares (
  token_sha256  bytea PRIMARY KEY,           -- sha256 of the 32-byte random token; the token itself is never stored
  owner_id      uuid NOT NULL,
  notebook_id   uuid NOT NULL,
  snapshot      jsonb NOT NULL,              -- projectForShare(doc) at share time (or at "Update shared copy")
  snapshot_bytes integer NOT NULL CHECK (snapshot_bytes <= 2097152),
  snapshot_at   timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  FOREIGN KEY (owner_id, notebook_id) REFERENCES notebooks (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS shares_owner_notebook ON shares (owner_id, notebook_id);

CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    text PRIMARY KEY,
  sha256      text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
```

Notes on the shape:

- **Users and sessions come from Neon Auth**, in `neon_auth` (Better
  Auth's `user`, `session`, `account`, `verification` tables). We don't
  write there. Neon's managed upgrades stay inside `neon_auth` and
  don't touch `public`. That is also why `app_users.auth_user_id` is a
  plain unique column, not a foreign key into the managed schema.
- `app_users` is created lazily, on the first authenticated request
  that needs it: `INSERT … ON CONFLICT (auth_user_id) DO NOTHING
  RETURNING id`, then a `SELECT` if nothing was returned. That's
  idempotent.
- **`(owner_id, id)` as the key.** Notebook ids are made in the browser
  and already exist in localStorage. With a composite key, a user who
  sends a notebook id that someone else owns writes a *separate* row in
  their own namespace, never someone else's. This closes the IDOR case
  at the key level, not only in a `WHERE` clause.
- **`schema_version`** mirrors a new `schemaVersion` field on
  `StoredNotebook`. Today's shape is `1`. Client code owns migrations,
  as `migrateInlineCharts` does today, through a single
  `migrateNotebook(doc)` chain. The server checks only the envelope
  (id, title, a `blocks` array, an integer version, the size).
- **Chats use the same envelope** in their own table, not a shared
  `documents` table with a `kind` column. The repository functions are
  shared and take the table from a fixed allowlist of two names. A
  separate table keeps ownership checks and the structural test simple,
  and gives chats their own cap and `turn_count`.
- **Trash is a column, not a table.** `deleted_at` set means "in
  Trash". Every list query filters `deleted_at IS NULL`; the Trash view
  filters the opposite. Restoring clears it.
- **Snapshots live in `shares`.** A share link reads only
  `shares.snapshot` and never the live notebook, so later edits can't
  leak into a link that was already sent.
- **No server-side history of edits.** `revision` is a counter, not a
  log. The undo stack stays in the browser. That keeps storage small
  and means there is no edit history to leak.

### Migrations approach

Numbered plain SQL files in `web/db/migrations/NNNN_name.sql`, applied
by `web/scripts/db-migrate.mjs` (`pnpm db:migrate`).

How the runner works:

- It connects with `DATABASE_URL_UNPOOLED` (direct, not pooled) and
  takes a `pg_advisory_lock`.
- It applies each file not yet in `schema_migrations`, inside a
  transaction, and records the file's SHA-256.
- It **fails the run** if a file it has already applied has changed.
  It never re-applies silently. That's the repo's "fail the run" error
  path.

Why this approach:

- **It matches the repo's convention.** INFRA.md says "Declare … then
  create it with an idempotent script… running it twice changes
  nothing". Each SQL file uses `IF NOT EXISTS`, and the runner records
  what it applied. Running it twice is a no-op either way.
- **No new framework.** The repo uses no ORM, and the notebook table is
  one jsonb column. Prisma or Drizzle would add a code generator and a
  migration DSL to maintain about ten queries. The runner is about 60
  lines and depends only on the driver we already need.
- **The operator runs it, not the Vercel build.** A build runs for
  every preview deploy and would migrate production from an unmerged
  branch. Migrations run by hand, before merging the PR that needs
  them, with `DATABASE_URL_UNPOOLED` from `vercel env pull`. Every
  migration is additive, so code that is already deployed keeps
  working.
- **It is mechanical.** A `node --test` structural test checks that
  every migration file uses `IF NOT EXISTS` (or `IF EXISTS`) on each
  `CREATE`/`DROP`, and that filenames are contiguous.

---

## 4. Sync model

Local-first: `localStorage` stays the working copy for everyone. Undo,
redo, the editor and export keep working with no network. For a
signed-in user, Postgres is the durable copy and the way between
devices.

### The API (all `runtime = "nodejs"`, all require a session)

The same routes exist under `/api/notebooks` and `/api/conversations`
(shown here as `/api/<kind>`):

| Route | Does |
|---|---|
| `GET /api/<kind>` | List: `id, title, revision, updated_at`, trashed items excluded. `?trash=1` lists Trash with `deleted_at`. |
| `GET /api/<kind>/:id` | The document plus `ETag: "<revision>"`. |
| `PUT /api/<kind>/:id` + `If-Match: "<rev>"` (or `If-None-Match: *` to create) | Writes the document if `revision` matches; returns the new revision. |
| `DELETE /api/<kind>/:id` + `If-Match` | Moves the item to **Trash** (`deleted_at = now()`, `revision + 1`). |
| `POST /api/<kind>/:id/restore` | Takes it out of Trash. |
| `DELETE /api/<kind>/:id?forever=1` | Deletes it now (from Trash only); its shares go with it (cascade). |
| `POST /api/<kind>/import` | First-sign-in import, see below. |

Two rules make the `PUT` idempotent:

- **Same bytes are a no-op.** If the incoming `doc_sha256` equals the
  stored one, the server returns `200` with the current revision,
  whatever `If-Match` says. A retry after a lost response therefore
  succeeds instead of reporting a false conflict.
- **A stale revision returns `409`** with the server's document and
  revision, and nothing is written.

### When the client saves

- `commit()` writes localStorage synchronously, as today. It then marks
  the notebook **dirty** in a small sync record
  (`mq:sync:v1:<id>` = `{ baseRevision, dirty, lastError? }`) and
  schedules a push **2 s after the last commit** (debounce). Typing
  already coalesces into one undo step over 1 s, so this is about one
  request per pause in typing.
- A push is also flushed on `visibilitychange → hidden`. A `pagehide`
  `fetch(…, {keepalive: true})` is limited to 64 KB, too small for a
  notebook, so we don't rely on it. The dirty marker is what makes an
  interrupted push safe: the next load pushes again.
- Only one push per notebook is in flight at a time. Edits made during
  a push schedule the next one.

### What the user sees

A small status line in the notebook header:

- `Saved on this device` (anonymous, or sync off)
- `Syncing…`
- `Synced` (plus time, on hover)
- `Not synced · retrying in 30 s` (offline, or the server is down)
- `Not synced · <reason>` (a permanent rejection, see below)

### Conflicts

These come from two tabs, or two devices. A `409` returns the server's
`doc` and `revision`:

1. **This copy has no unsaved edits** (it isn't dirty, for example it
   was never edited on this device): take the server's copy silently
   and replace the local one.
2. **Both changed:** **nothing is overwritten.** A banner above the
   sheet says *"This notebook was changed on another device at 14:32."*
   with three buttons:
   - **Keep mine** forces a `PUT` with the server's revision.
   - **Use theirs** replaces the local copy. The local one goes onto the
     undo stack, so ⌘Z brings it back.
   - **Keep both** saves the local copy as a new notebook titled
     "… (copy from this device)".

   Until the user chooses, edits keep going to the local copy and
   pushes pause.

There is no block-level merge in v1. Whole-document last-writer-wins
with an explicit choice is predictable. A block merge would have to
understand Team B's model, which is still changing. Revisit if
conflicts turn out to be common.

**Several tabs on one device** share localStorage, so most conflicts
happen there. A `BroadcastChannel("mq-notebooks")` message after each
local commit (`{id, updatedAt}`) makes other tabs showing the same
notebook reload it, unless they have their own uncommitted text-field
edit. In that case they show the same banner. This also fixes a
problem that exists today without accounts: two tabs silently
overwrite each other's localStorage copy.

### Offline and anonymous fallback

- **Anonymous:** exactly today's behaviour. No network calls for
  notebooks.
- **Signed in, offline or the database is down:** edits land locally,
  the status says "Not synced", and retries back off (see
  [Reliability](#8-reliability)).
- **Eviction.** `storage.ts` evicts the oldest entries when it is over
  50 entries or over quota. **It must never evict a dirty notebook.**
  For a signed-in user, evicting a clean synced notebook is harmless:
  it is reloaded from the server when opened. The notebook list for a
  signed-in user merges `GET /api/notebooks` with the local index.

### Importing localStorage notebooks on first sign-in

On the first sign-in on a browser that has local notebooks or chats
without an owner, a dialog asks: *"Add the 7 notebooks and 12 chats on
this device to your account?"* with **Add all / Choose… / Not now**. Asking matters on a
shared computer.

`POST /api/notebooks/import` takes up to 20 `{id, doc}` per call. Each
one runs this:

```sql
INSERT INTO notebooks (owner_id, id, title, schema_version, doc, doc_sha256, doc_bytes)
VALUES ($owner, $id, …)
ON CONFLICT (owner_id, id) DO NOTHING
RETURNING revision;
```

- **Inserted:** the result is `imported`, with revision 1.
- **Not inserted, same `doc_sha256`:** `already_imported`, with the
  current revision.
- **Not inserted, different hash:** `conflict`. The client handles it
  as a normal conflict.

Each local entry records which account it was imported into
(`mq:sync:v1:<id>.owner`), so the dialog doesn't come back.

**Running the import twice, or in two tabs at once, gives the same
result.** It is a pure insert-if-absent, keyed by `(owner, id)`, and
the hash check tells "already there" apart from "someone changed it".
A test runs the import twice and checks the outcome is identical.

Chats are imported the same way, through `POST /api/conversations/import`,
with the same three outcomes. Notebooks are imported before chats, so
a chat's `notebookId` link points at a notebook that is already in the
account.

**Signing out** removes this account's *synced* notebooks and chats
from the browser and keeps anonymous ones. If any item is still dirty,
sign-out first says so and offers to wait or keep them local.

### Chats (conversations)

**Where chats live today.** Only in the browser. `StoredConversation`
is kept in `localStorage` under `mq:conversations:v1:*` (LRU, 50
entries) by `web/components/chat/chat-container.tsx`. The client sends
the history with every `/chat` turn. agent-service keeps **no
conversation store**:
- its replay cache (`core/agent/memory.py`) is an in-process LRU+TTL
  of answer digests, keyed by the question, not by the conversation;
- `conversation_id` is used only to group tracing spans and as a log
  and PostHog id.

So syncing chats is a web-app change only. The agent needs no change,
and a chat continued on another device sends the same history the
agent would have seen on the first.

**What is stored.** The `StoredConversation`, whole, as the browser
holds it:
- `title`;
- `history` (user, assistant and **tool** messages; tool output is
  most of the size);
- `evidenceByTurnId` (the evidence cards: sources, datasets,
  `tool_result.coverage`);
- `turnRecords` (server-built, last 50);
- `notebookId`.

It gets a new `schemaVersion: 1`, with a `migrateConversation` chain
like the notebook one.

**Provenance is kept.** Stored answers keep their sources and coverage
**exactly as returned**:
- the server validates only the envelope (id, title, a `history`
  array, version, size) and stores `doc` as sent;
- the client never rewrites `history` or `evidenceByTurnId` when
  syncing or migrating, except for additive shape changes;
- chats aren't editable today, and sync adds no editing.

**When it syncs.**
- After each **finished** turn, on the same `conversations.save` that
  already runs after `done`. Turns still streaming are never pushed.
- On delete (to Trash) and on linking a notebook.
- No debounce is needed: these are rare, discrete writes.

**Conflicts.** A chat only grows: turns are appended and never edited.
On a `409` the client compares the two histories by their user
messages and keeps the first rule that fits:

1. **One is a prefix of the other** (the usual case: the other device
   is just behind): take the longer one, fast-forward, and say nothing.
   Then `notebookId` is merged (keep whichever is set) and the title is
   taken from the newer copy.
2. **Both added turns after a common prefix** (the same chat continued
   on two devices while offline): the server copy stays as the chat,
   and the local copy is saved as a **new chat** titled
   "… (continued on this device)", with a toast linking both. Nothing
   is lost and no banner blocks the composer.

`turn_count` lets the server answer "is the incoming chat behind?"
without opening the document.

**Size.** One turn with its tool messages and evidence measures about
10–40 KB in the captured `/chat` responses (`web/tests/fixtures/*.sse`).
So 2 MB holds roughly 50–200 turns. The existing 200-message wall
(`lib/history.ts`) already ends a chat at about 50–60 question turns,
so most chats fit.

A chat over 2 MB is **quarantined, not dropped**:
- it stays in the browser, marked `Not synced · chat too long to sync`;
- that message offers **Open as notebook**, which keeps only the
  answers, plus **New chat**;
- the server logs `conversation_rejected` with `reason: "too_large"`.

### Trash (30 days)

Decided: deleting moves an item to Trash for 30 days.

- **Signed in.**
  - `DELETE` sets `deleted_at`.
  - Notebooks and chats have a **Trash** view (in the notebook and chat
    switchers) with **Restore** and **Delete forever**.
  - A trashed item's share links stop working (404) and work again if
    it is restored.
  - Other devices see `deleted_at` on their next list sync and move
    their local copy to Trash too. If that local copy is dirty, it is
    restored instead and pushed: an unsynced edit outranks a delete,
    and the user can delete again.
- **Anonymous.** The same 30-day Trash in localStorage: a `deletedAt`
  on the entry. Trashed entries are purged on load once older than 30
  days, and the LRU evicts trashed entries first.
- **Purging.**
  - A daily Vercel Cron job (`/api/cron/purge-trash`) runs:

    ```sql
    DELETE FROM notebooks WHERE deleted_at < now() - interval '30 days';
    DELETE FROM conversations WHERE deleted_at < now() - interval '30 days';
    ```

  - Hobby allows cron jobs once a day, with ±59 min precision. That's
    enough here (<https://vercel.com/docs/cron-jobs/usage-and-pricing>,
    checked 2026-12-17).
  - The route requires `Authorization: Bearer $CRON_SECRET`, which
    Vercel sends to cron jobs.
  - It is idempotent: a second run that day deletes nothing.
  - If a run is missed, lists still hide items past 30 days, and the
    next run deletes them.
- **Caps.** Trashed items don't count toward the 200-item caps. They do
  count toward the 100 MB per-account total until they are purged.

---

## 5. Share links

- **Creating a link.** The owner clicks **Share → Create link**. The
  server makes 32 random bytes, base64url-encodes them as the token,
  and stores `sha256(token)`. It returns
  `https://maple-query.vercel.app/s/<token>` once. The owner's notebook
  menu lists active links (created date, *Revoke*). It can show them
  because the client keeps the token it was given; the server can
  never show a token again.
- **Snapshot at share time** (decided). When the link is created, the
  server runs `projectForShare(doc)` and stores the result in
  `shares.snapshot`. The link always shows that snapshot. Later edits
  to the notebook don't appear until the owner clicks **Update shared
  copy**, which replaces the snapshot in place (same URL,
  `snapshot_at` updated). That fits handing a notebook in: what the
  reader sees is what was sent.
- **Viewing** (`/s/[token]`, a server component).
  - The server hashes the token and looks up a share with
    `revoked_at IS NULL` whose notebook isn't in Trash.
  - It renders `shares.snapshot` read-only, with the same components
    in a read-only mode, and a line saying "Shared on 17 Dec 2026".
  - It never reads the live `doc`.
- **The public projection** is a pure function, `projectForShare(doc)`
  in `lib/share.ts`, with unit tests. It runs on the server before the
  snapshot is stored, so the full document is never stored in, or
  served from, a share.
- **Only notebooks can be shared** in v1, not chats. A chat can be
  shared by opening it as a notebook first.
- **Limit:** 50 active links per account. Snapshots count toward the
  100 MB account total.

  | Kept | Dropped |
  |---|---|
  | title, `createdAt` | `source.conversationId`, every block's `conversationId` |
  | blocks not `hidden` (the same filter as export) | hidden blocks |
  | the **answer as shown** (`editedText ?? assistantText`) and its "Edited" label (provenance, as in exports) | the *original* text of an edited answer, `versions` (earlier answers), `answerNo` |
  | citations, sources, the datasets and SQL that charts and **Data** need (public government data) | `suggestions`, `errorMessage`, `autoRun`, `scopePackageIds`, legacy `chart` |
  | chart blocks and their overrides | owner id, email, name, `revision`, share list |

- **What the viewer can do:** read, open **Data**, and export (PDF, Word,
  Markdown). A **Copy to my notebooks** button copies the projection,
  not the original, into the viewer's localStorage under a new id.
- **Headers:**
  - `Cache-Control: private, no-store`, so revoking works on the next
    request and no CDN keeps a copy;
  - `X-Robots-Tag: noindex`;
  - `Referrer-Policy: no-referrer`, so the token doesn't leak through
    links out to government sites. The share page links to many of
    them.
- **Revoking** sets `revoked_at`. The URL then returns the same 404 as a
  token that never existed, so a revoked link and a wrong guess look
  the same. Moving the notebook to Trash disables its links. Deleting
  it forever (or the 30-day purge) deletes its shares (cascade).

---

## 6. Security and privacy

### Ownership on every query

- **One door.** All SQL lives in `web/lib/server/repo.ts`. Its
  functions take `ownerId` as the first argument, and every statement
  on `notebooks`, `conversations` or `shares` filters on it. The one
  exception is the cron purge, which deletes only by `deleted_at` and is
  allowlisted by name in the structural test. Route
  handlers get `ownerId` only from `requireUser()` (the session, then
  `app_users`), never from the request body or URL.
- **The rule is mechanical.** A `node --test` structural test parses
  `repo.ts` and fails if any SQL string that names `notebooks`,
  `conversations` or `shares` lacks `owner_id`. Allowlisted by name:
  `getSharedNotebook(tokenHash)` and `shareIsLive(tokenHash)`, which
  look up through `shares`, and the purge. A
  second test fails if any module outside `lib/server/` imports the
  database driver.
- **Server-only.** No `"use client"` module may import from
  `lib/server/`. The same structural test checks this, so it needs no
  extra package such as `server-only`.
- **Optional later:** Postgres row-level security as a second layer
  (`SET LOCAL app.user_id` inside `sql.transaction`). It isn't needed
  for v1, because the composite key and the single repository module
  already cover the risk.

### Threat model

| Threat | Mitigation |
|---|---|
| **IDOR on notebook or chat ids** (guessing or reusing another user's id) | Every read and write is keyed by `(owner_id, id)`, with `owner_id` from the session. Someone else's id finds nothing (404) or creates a row in your own namespace. Ids are random UUIDs anyway. |
| **Share-token guessing** | 256-bit tokens; only the hash is stored, so a database leak doesn't reveal working links. Revoked and unknown tokens get the same 404. Constant-time comparison isn't needed because the lookup is by hash. |
| **CSRF on mutations** | Better Auth's cookies are `SameSite=Lax`, so cross-site `POST`/`PUT`/`DELETE` arrive without them. Mutating routes also require `Content-Type: application/json` and an `Origin` header matching the deployment (a structural test checks each mutating route calls `assertSameOrigin`). No `GET` changes state. |
| **XSS through shared notebooks** | Shared notebooks render through the same `rehype-sanitize` and `span[style]` filters as today (see [web](../services/web.md#prose-formatting)). The projection doesn't add raw HTML. |
| **Spoofed user identity to the agent** | Covered in [section 2](#how-the-session-reaches-apimq): the relay builds upstream headers from scratch. |
| **Oversized or abusive writes** | 2 MB per notebook or chat (also checked by a `CHECK` constraint), 200 notebooks and 200 chats per account, 100 MB per account in total, 50 active share links, 20 items per import call. Vercel's 4.5 MB request limit sits behind these. |
| **Session theft** | HttpOnly, Secure, signed cookies (`NEON_AUTH_COOKIE_SECRET`). Sign out everywhere through Better Auth's revoke-sessions. |

### Secrets

| Secret | Where it lives |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `PG*` | Injected by the Vercel integration |
| `NEON_AUTH_BASE_URL` | Injected if Auth is on; otherwise added by the lead |
| `NEON_AUTH_COOKIE_SECRET` | Added by the lead |
| `CRON_SECRET` | Added by the lead; Vercel sends it to the trash-purge cron job |
| `NEON_API_KEY` | Added by the lead (PR 7), **Production only**: a project-scoped Neon API key, used only to delete a Neon Auth user on account deletion |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Added by the lead, **Production only**. They are a record of the values; Neon Auth holds the working copy and the app doesn't read them. |

- All of them are server-only and marked **Sensitive** in Vercel.
  `next.config.js` already fails the build if any `NEXT_PUBLIC_` name
  contains `SECRET` or `TOKEN`. That check should be extended to
  `DATABASE` and `PG`.
- Vercel's encrypted environment is the web app's secret store. That's
  how `MAPLEQUERY_API_TOKEN` is held today, which fits "read at runtime
  from a secret store".
- Logs never include `doc`, emails or tokens. Structured log lines
  carry `owner_id` (opaque), `notebook_id`, `revision`, `bytes` and a
  `reason`.

### Personal data stored

| Data | Where | Why |
|---|---|---|
| Email, name, avatar URL (from Google), email-verified flag | `neon_auth.user` | Sign-in |
| Sessions: token, expiry, **IP address and user agent** (Better Auth defaults) | `neon_auth.session` | Session management |
| Google account link | `neon_auth.account` | OAuth |
| Notebooks: the user's questions, edits and titles | `notebooks.doc` | The product |
| Chats: questions, answers, tool output and evidence, as returned | `conversations.doc` | The product |
| Share records and their snapshots | `shares` | Share links |
| Trashed notebooks and chats (up to 30 days) | `deleted_at` rows | Trash |

**Delete my account** (account page; asks for confirmation by typing
the email). It is idempotent, and safe to retry if it stops halfway:

1. Set `app_users.deleted_at` (blocks new writes).
2. `DELETE FROM app_users WHERE id = $1`. This cascades to `notebooks`,
   `conversations` and `shares`, trashed items included. Account
   deletion skips the Trash.
3. Delete the auth user through Neon Auth (which removes `user`,
   `session` and `account`). *As built (PR 7):* Better Auth's
   `deleteUser` is disabled on Neon Auth, so this goes through the Neon
   management API with `NEON_API_KEY`. If this fails, the step is
   retried on that session's next request. *As built:* step 2 deletes
   the rows but keeps the marked `app_users` row as a tombstone (a
   session cached for up to 5 minutes would otherwise recreate the
   account); the daily purge removes it after a day.
4. Clear this browser's synced notebooks and chats.

Neon keeps 6 hours of restore history on Free, so deleted rows are gone
from point-in-time restore within 6 hours. The privacy note should say
so. **Export all** (one JSON file of every notebook and chat) sits next to
*Delete* on the account page.

### Fit with `docs/SECURITY.md`

SECURITY.md was written for a read-only pipeline. Here is how this
design meets each section:

- **Secrets:** yes, as above.
- **Storage:**
  - "non-public" holds. The database isn't reachable without the
    credentials, and share pages expose only the projection.
  - "IAM checked in" becomes: Neon and Vercel settings are written down
    in INFRA.md, and schema changes are checked-in migrations.
- **Dependencies:** two new direct dependencies, `@neondatabase/serverless`
  and `@neon/auth`. Both are well maintained and made by the database
  vendor. They are pinned, with the lockfile committed, and noted in
  their PRs.
- **Source surface:** unchanged.
- **New section (in PR 2):** "User data". It lists what is stored, the
  ownership rule and its test, share-token handling and account
  deletion.

---

## 7. Not planned: spend caps

Not planned (decided 2026-12-17). The OpenAI key has auto top-up off,
and the user will ask if caps are wanted later. Accounts would make
per-user caps possible, counted in the relay from each turn's
`done.total_dollars`. Nothing in this design depends on caps.

---

## 8. Reliability

Following [RELIABILITY.md](../RELIABILITY.md).

| Situation | Behaviour |
|---|---|
| **Neon cold** (scaled to zero) | The first query wakes it in "a few hundred milliseconds" (Neon docs). The status shows `Syncing…`. There is no special handling, just a 10 s request timeout. |
| **Neon slow, or a request times out** | The push fails and retries with backoff at 2 s, 5 s, 15 s, 30 s, then every 60 s, **at most 10 attempts per page session**. That bound comes from RELIABILITY.md. The notebook stays dirty, so a new page load starts a fresh, bounded attempt. The status shows `Not synced · retrying in …` and a **Retry now** button. |
| **Neon down or suspended** (SQLSTATE `53000`, HTTP 402, 5xx) | Same as slow. The API maps them to `503 {reason: "db_unavailable" \| "db_suspended"}`, and the status says so in words ("Cloud sync is paused; your notebook is saved on this device."). The notebook list falls back to local entries. Share pages show "This shared notebook can't be loaded right now", never a blank page. |
| **Permanent rejection** (over 2 MB, over 200 items, over the 100 MB account total, newer `schema_version` than this client understands, malformed) | **Quarantine, not drop.** The server returns `422 {reason}`. The client keeps the local copy, stops retrying that version, and shows `Not synced · notebook is over 2 MB` or `Not synced · chat too long to sync` (for example). The server logs `notebook_rejected` or `conversation_rejected` with `owner_id`, the id, `bytes` and `reason`. The next edit or turn retries once. |
| **Trash purge cron missed or run twice** | Lists hide items trashed more than 30 days ago whether or not they have been purged. The next run deletes them; a second run the same day deletes nothing. The cron logs `trash_purged` with row counts. |
| **Lost response after a successful write** | The retry has the same `doc_sha256`, so it gets a `200` no-op (section 4). This is the idempotency rule for the one non-idempotent-looking entry point. |
| **Client reads a doc with a newer `schema_version`** (an old tab after Team B ships) | The notebook opens **read-only** with "This notebook was saved by a newer version of MapleQuery. Reload to edit." An old client never writes an older shape over a newer one. The server also rejects a `PUT` whose `schema_version` is lower than the stored one, with `422 {reason:"schema_downgrade"}`. |
| **Sign-in or auth service unavailable** | The app works anonymously. Notebooks already on the device stay usable. |
| **Migration run twice** | The runner skips applied files, and each file is `IF NOT EXISTS`. A *changed* applied file fails the run. |
| **Import run twice** | Insert-if-absent plus a hash comparison; the same outcome (section 4). |
| **Account deletion interrupted** | Each step is idempotent and is finished on retry (section 6). |

No `catch {}` swallows a sync error. Every failure path either retries
(bounded), quarantines with a named reason the user can see, or shows
an error.

---

## 9. Rollout

Small PRs, each deployable on its own. Until a PR turns something on,
anonymous users see no change.

| PR | Ships | Tested by |
|---|---|---|
| **0** (this PR) | This design and its link from `docs/index.md`. | Review. |
| **1. Database and migrations** | `web/db/migrations/0001_accounts.sql`, `web/scripts/db-migrate.mjs`, `pnpm db:migrate`, `web/lib/server/db.ts`, the `@neondatabase/serverless` dependency. INFRA.md gets a Neon section (region, plan, compute cap, how to migrate). No user-visible change. | `node --test`: runner order, checksum mismatch fails the run, skip-applied (fake executor), and the `IF NOT EXISTS` structural test. Manually: `pnpm db:migrate` twice against the dev database; the second run prints "nothing to apply". |
| **2. Sign-in** | `@neon/auth`, `app/api/auth/[...path]`, a sign-in page (email code and Google), an account menu in the masthead, lazy `app_users`. `/api/mq` moves to `runtime = "nodejs"` and adds `X-MQ-User`; agent-service accepts the header (log field and PostHog id only). SECURITY.md gets the "User data" section; web.md's "What this is not" is updated. | Unit: the relay never forwards a client-sent `X-MQ-User` and adds it only with a session. Preview: a cold-agent `/chat` still streams on Node. Manual: sign in and out with an email code on production and localhost, and with Google on production. Check that a preview deployment offers no sign-in. Agent-service: pytest that the header is optional and ends up only in logs. |
| **3. Notebook and chat API** | `lib/server/repo.ts` (one implementation, table from a two-name allowlist); `/api/notebooks` and `/api/conversations` (list, get, put, trash, restore, delete forever, import); `schemaVersion: 1` on `StoredNotebook` and `StoredConversation`; `migrateNotebook()` (wraps `migrateInlineCharts`) and `migrateConversation()`; `assertSameOrigin`; the trash-purge cron route and its `vercel.json` entry (daily). No sync UI yet. | `node --test` with a fake `sql` tag: `If-Match` conflict, same-hash no-op, 2 MB, 200-item and 100 MB-account limits, downgrade rejection, import twice gives the same result, trash then restore, purge run twice deletes once, the cron route refuses a request without `CRON_SECRET`. Structural tests: `owner_id` in every statement, the driver imported only under `lib/server/`, `assertSameOrigin` on every mutating route. |
| **4. Notebook sync in the client** | `lib/sync.ts` (dirty records, 2 s debounce, bounded backoff, status line, conflict banner, `BroadcastChannel`), no eviction of dirty entries in `storage.ts`, the first-sign-in import dialog, the server-merged notebook list, the notebook Trash view (local and synced), sign-out cleanup. | `node --test` on the sync state machine with a fake fetch and clock: offline, then 503, then recovery; 409 when clean (silent) and when dirty (banner); retry-after-lost-response; eviction skips dirty entries; a remote trash of a dirty local copy restores it. Manual: two browsers, edit both, see the banner, try all three choices. |
| **5. Chat sync** | The same engine for `StoredConversation`: push after each finished turn, fast-forward or "continued on this device" fork on conflict, chats in the import dialog, the chat Trash view, the "chat too long to sync" quarantine with **Open as notebook**. | `node --test`: prefix fast-forward in both directions, a diverged history forks into a new chat with nothing lost, `history` and `evidenceByTurnId` are byte-identical after a round trip (provenance), and an over-2 MB chat is kept locally with its reason. Manual: start a chat on one device and continue it on another. |
| **6. Share links** | Share menu, `/api/shares` (create, list, update snapshot, revoke), `/s/[token]` read-only page that renders `shares.snapshot`, `projectForShare`, "Copy to my notebooks". | `node --test` on `projectForShare`: no hidden blocks, no `versions`, no original text of an edited answer, no conversation or owner ids. A test that editing the notebook after sharing leaves the link unchanged until **Update shared copy**. Manual: a revoked or trashed notebook's link returns 404 on the next load; `curl -I` shows `no-store`, `noindex` and `no-referrer`. |
| **7. Account page** | Export all (JSON, notebooks and chats), delete account (idempotent, section 6), privacy note (data stored in the US, what's kept, 30-day trash). | Test that deletion interrupted after step 2 completes on the next request. Manual: delete, then the database has no rows for that user. |

**Where Team B's notebook-model work fits** (sections, per-paragraph
hide, WYSIWYG text blocks):

- **Before PR 3:** Team B changes the `StoredNotebook` shape freely and
  adds `schemaVersion` itself (absent means 1, its new shape is 2),
  with a `migrateNotebook` step from 1 to 2. PR 3 then adopts that
  chain.
- **After PR 3:** Team B bumps `CURRENT_SCHEMA_VERSION` and adds one
  migration step. It needs no database migration and no server change:
  the server stores `doc` as given and checks only the envelope. The
  read-only rule above protects open old tabs.
- **One coordination point:** `projectForShare` (PR 6) reads block
  fields to strip private ones. If Team B adds a field that holds
  private or draft content (a per-paragraph *hidden* flag, for
  example), it must update `projectForShare` and its test in the same
  PR. PR 6 adds a test that fails when a block type has a field the
  projection doesn't classify as kept or dropped, so this can't be
  missed.

### Provisioning steps (NOT DONE)

> **None of these have been run.** The lead runs them before PR 1 is
> merged. Each one can be repeated safely, or is a one-time console
> action.

1. **Vercel dashboard** → the team that owns `maplequery-web` →
   **Marketplace** (or Storage) → **Neon** → **Install** → **Create
   New Neon Account**. Choose the team.
2. **Region:** `aws-us-east-1` (US East, N. Virginia). There is no
   Canadian region.
3. **Plan: Free.** Confirm the price shows $0 and that no card is asked
   for. If a card is required, **stop** and raise it with the user.
4. **Auth: on** (Managed Better Auth). Realtime: off (it can only be
   enabled at creation, and we don't need it).
5. **Connect to project** `maplequery-web`:
   - environments Production, Preview, Development;
   - **Preview database branching: off** (10-branch limit);
   - no custom prefix, so the names are `DATABASE_URL`,
     `DATABASE_URL_UNPOOLED`, `PG*`, `NEON_AUTH_*`;
   - store as **sensitive**.
6. **Neon console** → the project → Branches → `main` → compute:
   **autoscaling max 0.25 CU** (min 0.25). Check that scale-to-zero is
   5 minutes.
7. **Neon console** → Auth:
   - add trusted domains `https://maple-query.vercel.app` and
     `http://localhost:3000`;
   - **do not** add any preview URL (sign-in is off on previews);
   - enable email one-time codes (shared sender);
   - leave Google **off** until step 8 is done, rather than on Neon's
     shared development client.
8. **Google OAuth client** (GCP project `maplequery` → Google Auth
   Platform, or APIs & Services → OAuth consent screen / Credentials):
   1. **Consent screen:**
      - User type **External**; app name "MapleQuery"; support and
        developer email; app home page `https://maple-query.vercel.app`;
        authorised domain `maple-query.vercel.app`.
      - Scopes: `openid`, `email`, `profile` only.
      - Publishing status **In production**. With only these basic
        scopes, no app verification, test-user list, warning screen or
        7-day expiry applies. Leaving it in *Testing* would also work
        for the same reason, but *In production* avoids surprises if a
        scope is ever added.
      - Optional: brand verification, to show the app name and logo.
   2. **Credentials → Create OAuth client ID → Web application**,
      named "MapleQuery production":
      - Authorised JavaScript origin: `https://maple-query.vercel.app`.
      - Authorised redirect URI: `<NEON_AUTH_BASE_URL of the production
        branch>/callback/google`, exactly as Neon's Auth settings show
        it. Add no preview or localhost URIs.
   3. **Vercel** → `maplequery-web` → Settings → Environment Variables:
      - add `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`;
      - mark them **Sensitive**, scope them to **Production only**;
      - the app code does not read them, because Neon Auth performs the
        OAuth exchange. They are the project's single record of the
        values, so they can be rotated or re-entered without opening
        GCP.
   4. **Enable in Neon Auth:** Neon console → Auth → Google → use your
      own credentials, and paste the client ID and secret. The CLI or
      API (`neon neon-auth oauth-provider add --provider-id google …`)
      also works; in the console, switching from shared to own keys
      means removing and re-adding Google, which leaves a short gap.
      Since Google stays off until now, there is no gap.
   5. Check: on production, "Continue with Google" shows the consent
      screen and returns signed in. On a preview URL, no sign-in is
      offered.
9. **Vercel** → `maplequery-web` → Settings → Environment Variables:
   - add `NEON_AUTH_COOKIE_SECRET` (`openssl rand -base64 32`),
     sensitive, in all environments;
   - add `NEON_AUTH_BASE_URL` if the integration didn't inject it;
   - add `CRON_SECRET` (`openssl rand -base64 32`), sensitive,
     Production only, for the trash-purge cron (PR 3).
10. **Local:** `cd web && vercel env pull .env.local` (don't commit it).
11. **Migrate:** `cd web && pnpm db:migrate` (after PR 1 is merged; it
    uses `DATABASE_URL_UNPOOLED`). Run it again; it should report
    nothing to apply.
12. **Redeploy** production, because Vercel pins env vars at build time.

---

## 10. Questions for the user: all resolved

| # | Question | Decision (2026-12-17) |
|---|---|---|
| 1 | Sync chats too? | **Yes, notebooks and chats** (section 4, "Chats"). |
| 2 | Live or snapshot share links? | **Snapshot at share time**, with an explicit **Update shared copy** (section 5). |
| 3 | Sign-in methods? | **Email one-time codes and Google** at launch. Our own Google OAuth client. A custom email sender on our own domain is later. |
| 4 | Spend caps? | **No.** Not planned; possible later (section 7). |
| 5 | Data stored in the US (`aws-us-east-1`)? | **Accepted.** The privacy note says so (PR 7). |
| 6 | Sign-in on preview deployments? | **Off.** Production and localhost only. |
| 7 | Deleted notebooks? | **30-day trash**, for notebooks and chats (section 4, "Trash"). |
| 8 | Size caps? | **2 MB per notebook, 200 per account.** Chats match: **2 MB per chat, 200 per account**. A 100 MB per-account total (trash and share snapshots included) protects the 1 GB project. |
| 9 | Vercel plan? | **Hobby.** `maxDuration = 300` (the Hobby maximum). Hobby is non-commercial only, so Pro would be needed if MapleQuery became commercial. Hobby's once-a-day cron is enough for the trash purge. |
