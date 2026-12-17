# Accounts and Postgres: optional sign-in, synced notebooks, share links

Status: **design only** (2026-12-17). Nothing in this document has been
provisioned or built. The provisioning steps in
[Rollout](#9-rollout) are for the lead to run later.

Decided before this design:

- Postgres on **Neon**, installed through the **Vercel Marketplace**
  integration. It is managed and billed in the Vercel dashboard, and
  Vercel injects the database credentials. Free plan, no card, $0.
- **Accounts are optional.** Anyone can still ask questions and keep
  notebooks in `localStorage`. Signing in adds cross-device sync,
  durable notebooks and share links.

## Decision summary

| Question | Decision |
|---|---|
| Auth | **Neon Auth (Managed Better Auth)**. It is free up to 60k MAU, the same Vercel integration provisions it, and users and sessions live in our own database (`neon_auth` schema). Sign-in at launch by **email one-time code** and **Google** (our own OAuth client in GCP `maplequery`). Sign-in is off on preview deployments. Not Clerk, which adds another vendor holding user data. Not Auth.js, which is in maintenance mode under Better Auth and is more work to set up. |
| Session to `/api/mq` | The relay reads the session server-side (`auth.getSession()`) and adds `X-MQ-User: <user id>` to the upstream request beside the bearer token. The browser can't set that header, because the relay builds the upstream headers from scratch. The relay moves from the edge runtime to Node (Fluid compute, 300 s). |
| Database access | `@neondatabase/serverless` HTTP driver, plain SQL, no ORM. All SQL lives in one server-only repository module. Every statement on user data filters by `owner_id`, and a structural test enforces that. |
| Schema | `app_users`; `notebooks` holds **one jsonb document per notebook**, with `schema_version`, `revision` and `doc_sha256`; `shares` stores the token's hash, never the token; `usage_daily` holds the optional spend counters. The primary key is `(owner_id, id)`, so one user's notebook ids can never collide with another's. |
| Migrations | Numbered plain `.sql` files in `web/db/migrations/`, each one idempotent, plus a small runner (`pnpm db:migrate`) that records applied files with checksums. An operator runs it, as with `infra/scripts/apply_*.sh`. It doesn't run in the Vercel build. |
| Sync | **Local-first.** `localStorage` stays the working copy. A signed-in notebook is pushed 2 s after the last edit, as a whole-document `PUT` with `If-Match: <revision>`. |
| Conflicts | Optimistic concurrency on `revision`. On a 409 nothing is overwritten: if this copy has no unsaved edits it takes the server's copy silently, otherwise a banner offers **Keep mine / Use theirs / Keep both**. Tabs on one device coordinate with `BroadcastChannel`, so they rarely conflict. |
| Offline / down | Notebooks keep working locally. A status line reads "Saved on this device · syncing…", then "Synced". Retries are bounded, and an unsynced notebook stays marked so the next page load retries it. Nothing is evicted or dropped while it has unsynced changes. |
| First sign-in | The user is asked whether to add this browser's notebooks to the account. The import is idempotent (`ON CONFLICT DO NOTHING` plus a hash comparison), so running it twice changes nothing. |
| Share links | `/s/<token>`, read-only and server-rendered from a **public projection**: the visible answer only, with no hidden blocks, no earlier versions, no original-vs-edited text, no conversation ids and no account data. Tokens carry 256 bits of randomness and only their SHA-256 hash is stored. Revoking takes effect on the next request (`no-store`). |
| Spend caps | Optional, behind `MQ_SPEND_CAPS=off|observe|enforce`, default `off`. The relay counts each turn's `done.total_dollars` per user, per anonymous IP hash and globally. The global daily cap is the useful one. If Neon is unreachable, caps fail open. |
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
  - **Anonymous traffic never touches Postgres** unless spend caps are
    in `observe`/`enforce`. With caps on, the global counter is one
    small upsert per *finished turn*, not per page view.
  - Sync is debounced (2 s) and only signed-in users sync.
- **Storage.** A notebook holds its answers' rows and datasets, so
  expect roughly 50–500 KB of jsonb, which Postgres compresses (TOAST).
  1 GB is a few thousand notebooks. We cap one notebook at **2 MB**
  serialised and one account at **200 notebooks**, so one user can't
  fill the project.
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
                        3. [spend caps, if enabled: check, then count on `done`]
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

The doc decides the notebook storage shape: **one jsonb document per
notebook.** The coming notebook-model work (sections, per-paragraph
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
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS notebooks_owner_updated ON notebooks (owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS shares (
  token_sha256  bytea PRIMARY KEY,           -- sha256 of the 32-byte random token; the token itself is never stored
  owner_id      uuid NOT NULL,
  notebook_id   uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  FOREIGN KEY (owner_id, notebook_id) REFERENCES notebooks (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS shares_owner_notebook ON shares (owner_id, notebook_id);

-- Optional: spend caps (section 7). subject is 'u:<app_users.id>', 'a:<daily-salted ip hash>' or 'global'.
CREATE TABLE IF NOT EXISTS usage_daily (
  subject   text NOT NULL,
  day       date NOT NULL,                   -- America/Toronto calendar day
  turns     integer NOT NULL DEFAULT 0,
  dollars   numeric(10,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (subject, day)
);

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
- **No server-side history of edits.** `revision` is a counter, not a
  log. The undo stack stays in the browser. That keeps storage small
  and means there is no edit history to leak.
- **Usage counters** are only written when spend caps are enabled.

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

| Route | Does |
|---|---|
| `GET /api/notebooks` | List: `id, title, revision, updated_at`. |
| `GET /api/notebooks/:id` | The document plus `ETag: "<revision>"`. |
| `PUT /api/notebooks/:id` + `If-Match: "<rev>"` (or `If-None-Match: *` to create) | Writes the document if `revision` matches; returns the new revision. |
| `DELETE /api/notebooks/:id` + `If-Match` | Deletes the notebook and its shares (cascade). |
| `POST /api/notebooks/import` | First-sign-in import, see below. |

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

On the first sign-in on a browser that has local notebooks without an
owner, a dialog asks: *"Add the 7 notebooks on this device to your
account?"* with **Add all / Choose… / Not now**. Asking matters on a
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

**Signing out** removes this account's *synced* notebooks from the
browser and keeps anonymous ones. If any notebook is still dirty,
sign-out first says so and offers to wait or keep them local.

---

## 5. Share links

- **Creating a link.** The owner clicks **Share → Create link**. The
  server makes 32 random bytes, base64url-encodes them as the token,
  and stores `sha256(token)`. It returns
  `https://maple-query.vercel.app/s/<token>` once. The owner's notebook
  menu lists active links (created date, *Revoke*). It can show them
  because the client keeps the token it was given; the server can
  never show a token again.
- **Viewing** (`/s/[token]`, a server component). The server hashes the
  token, looks up a share with `revoked_at IS NULL`, loads the notebook
  by `(owner_id, notebook_id)`, and renders the **public projection**
  read-only, with the same components in a read-only mode. The view is
  **live**: it shows the owner's current version. (Open question 2
  offers a snapshot instead.)
- **The public projection** is a pure function, `projectForShare(doc)`
  in `lib/share.ts`, with unit tests. It is applied on the server, so
  the full document never reaches the viewer's browser.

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
  the same. Deleting the notebook deletes its shares (cascade).

---

## 6. Security and privacy

### Ownership on every query

- **One door.** All SQL lives in `web/lib/server/repo.ts`. Its
  functions take `ownerId` as the first argument, and every statement
  on `notebooks`, `shares` or `usage_daily` filters on it. Route
  handlers get `ownerId` only from `requireUser()` (the session, then
  `app_users`), never from the request body or URL.
- **The rule is mechanical.** A `node --test` structural test parses
  `repo.ts` and fails if any SQL string that names `notebooks` or
  `shares` lacks `owner_id`. One function is allowlisted:
  `getSharedNotebook(tokenHash)`, which joins through `shares`. A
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
| **IDOR on notebook ids** (guessing or reusing another user's id) | Every read and write is keyed by `(owner_id, id)`, with `owner_id` from the session. Someone else's id finds nothing (404) or creates a row in your own namespace. Ids are random UUIDs anyway. |
| **Share-token guessing** | 256-bit tokens; only the hash is stored, so a database leak doesn't reveal working links. Revoked and unknown tokens get the same 404. Constant-time comparison isn't needed because the lookup is by hash. |
| **CSRF on mutations** | Better Auth's cookies are `SameSite=Lax`, so cross-site `POST`/`PUT`/`DELETE` arrive without them. Mutating routes also require `Content-Type: application/json` and an `Origin` header matching the deployment (a structural test checks each mutating route calls `assertSameOrigin`). No `GET` changes state. |
| **XSS through shared notebooks** | Shared notebooks render through the same `rehype-sanitize` and `span[style]` filters as today (see [web](../services/web.md#prose-formatting)). The projection doesn't add raw HTML. |
| **Spoofed user identity to the agent** | Covered in [section 2](#how-the-session-reaches-apimq): the relay builds upstream headers from scratch. |
| **Oversized or abusive writes** | 2 MB per notebook (also checked by a `CHECK` constraint), 200 notebooks per account, 20 per import call. Vercel's 4.5 MB request limit sits behind these. |
| **Session theft** | HttpOnly, Secure, signed cookies (`NEON_AUTH_COOKIE_SECRET`). Sign out everywhere through Better Auth's revoke-sessions. |

### Secrets

| Secret | Where it lives |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `PG*` | Injected by the Vercel integration |
| `NEON_AUTH_BASE_URL` | Injected if Auth is on; otherwise added by the lead |
| `NEON_AUTH_COOKIE_SECRET` | Added by the lead |
| `MQ_IP_HASH_SECRET` | Optional, for spend caps; added by the lead |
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
| Share records | `shares` | Share links |
| Daily turn and dollar counts | `usage_daily` (if caps are on) | Spend caps |
| Anonymous: a **daily-salted HMAC** of the IP, never the raw IP; kept 30 days | `usage_daily` (if caps are on) | Spend caps |

**Delete my account** (account page; asks for confirmation by typing
the email). It is idempotent, and safe to retry if it stops halfway:

1. Set `app_users.deleted_at` (blocks new writes).
2. `DELETE FROM app_users WHERE id = $1`. This cascades to `notebooks`
   and `shares`. The same transaction runs
   `DELETE FROM usage_daily WHERE subject = 'u:'||$1`.
3. Delete the auth user through Neon Auth (Better Auth `deleteUser`,
   which removes `user`, `session` and `account`). If this fails, the
   step is retried. A user with no `app_users` row whose deletion is
   pending is finished on their next request.
4. Clear this browser's synced notebooks.

Neon keeps 6 hours of restore history on Free, so deleted rows are gone
from point-in-time restore within 6 hours. The privacy note should say
so. **Export all** (one JSON file of every notebook) sits next to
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

## 7. Spend caps (optional)

So far the project has chosen not to rate-limit, and the agent already
has a soft cap of about $0.35 per turn. Accounts make per-person caps
possible. The design ships **off** (`MQ_SPEND_CAPS=off`); the user
decides whether to turn it on.

- **Modes:**
  - `off`: no database calls on `/chat`.
  - `observe`: counts and logs `would_block`, never blocks.
  - `enforce`: blocks.
- **Counting.** The relay passes the SSE stream through and watches for
  the `done` frame (`total_dollars`, already sent by agent-service).
  After the stream ends it runs:

  ```sql
  INSERT INTO usage_daily (subject, day, turns, dollars)
  VALUES ($1, $2, 1, $3)
  ON CONFLICT (subject, day) DO UPDATE
    SET turns = usage_daily.turns + 1,
        dollars = usage_daily.dollars + $3;
  ```

  This runs for the user's subject (`u:<id>` or `a:<iphash>`) and for
  `global`. A turn that ends in `error` with no `done` counts as one
  turn and $0. Because counting happens after the stream, a lost count
  can only *undercount*, and only by one turn.
- **Checking** happens before relaying: one `SELECT` of today's rows for
  the subject and `global`. If one is over its cap, the relay answers
  with an SSE `error` frame ("Today's question limit is reached.
  It resets at midnight Toronto time. Sign in for a higher limit.")
  and never calls the agent.
- **Suggested starting caps** (open question 4):

  | Who | Cap |
  |---|---|
  | **Global** (the circuit breaker that protects the OpenAI bill) | $10/day |
  | Signed-in user | $2/day (≈10 turns) |
  | Anonymous IP | $0.50/day (≈2–3 turns) |

  A signed-in user's count follows the account across devices.
  Anonymous counting by IP is weak (shared NATs, VPNs), which is
  acceptable for a soft limit.
- **Database down → fail open.** Answering matters more than caps; the
  relay logs `spend_cap_unchecked` with the reason. The global cap is
  the one that protects money, so if the bill matters more than
  availability, flip that one cap to fail closed with
  `MQ_SPEND_CAPS_FAIL=closed`.
- **Compute-hour cost:** one read before and one upsert after each
  *turn*. At under 100 turns a day, that keeps the database awake less
  than 8 hours a day, inside the budget in section 1.

---

## 8. Reliability

Following [RELIABILITY.md](../RELIABILITY.md).

| Situation | Behaviour |
|---|---|
| **Neon cold** (scaled to zero) | The first query wakes it in "a few hundred milliseconds" (Neon docs). The status shows `Syncing…`. There is no special handling, just a 10 s request timeout. |
| **Neon slow, or a request times out** | The push fails and retries with backoff at 2 s, 5 s, 15 s, 30 s, then every 60 s, **at most 10 attempts per page session**. That bound comes from RELIABILITY.md. The notebook stays dirty, so a new page load starts a fresh, bounded attempt. The status shows `Not synced · retrying in …` and a **Retry now** button. |
| **Neon down or suspended** (SQLSTATE `53000`, HTTP 402, 5xx) | Same as slow. The API maps them to `503 {reason: "db_unavailable" \| "db_suspended"}`, and the status says so in words ("Cloud sync is paused; your notebook is saved on this device."). The notebook list falls back to local entries. Share pages show "This shared notebook can't be loaded right now", never a blank page. |
| **Permanent rejection** (over 2 MB, over 200 notebooks, newer `schema_version` than this client understands, malformed) | **Quarantine, not drop.** The server returns `422 {reason}`. The client keeps the local copy, stops retrying that version, and shows `Not synced · notebook is over 2 MB` (for example). The server logs `notebook_rejected` with `owner_id`, `notebook_id`, `bytes` and `reason`. The next edit retries once. |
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
| **3. Notebook API** | `lib/server/repo.ts`; `/api/notebooks` (list, get, put, delete, import); `schemaVersion: 1` on `StoredNotebook`; `migrateNotebook()` chain (wraps `migrateInlineCharts`); `assertSameOrigin`. No sync UI yet. | `node --test` with a fake `sql` tag: `If-Match` conflict, same-hash no-op, 2 MB and 200-notebook limits, downgrade rejection, import twice gives the same result. Structural tests: `owner_id` in every statement, the driver imported only under `lib/server/`, `assertSameOrigin` on every mutating route. |
| **4. Sync in the client** | `lib/sync.ts` (dirty records, 2 s debounce, bounded backoff, status line, conflict banner, `BroadcastChannel`), no eviction of dirty notebooks in `storage.ts`, the first-sign-in import dialog, the server-merged notebook list, sign-out cleanup. | `node --test` on the sync state machine with a fake fetch and clock: offline, then 503, then recovery; 409 when clean (silent) and when dirty (banner); retry-after-lost-response; eviction skips dirty entries. Manual: two browsers, edit both, see the banner, try all three choices. |
| **5. Share links** | Share menu, `/api/shares` (create, list, revoke), `/s/[token]` read-only page, `projectForShare`, "Copy to my notebooks". | `node --test` on `projectForShare`: no hidden blocks, no `versions`, no original text of an edited answer, no conversation or owner ids. Manual: a revoked link returns 404 on the next load; `curl -I` shows `no-store`, `noindex` and `no-referrer`. |
| **6. Account page** | Export all (JSON), delete account (idempotent, section 6), privacy note. | Test that deletion interrupted after step 2 completes on the next request. Manual: delete, then the database has no rows for that user. |
| **7. Spend caps** (if wanted) | `usage_daily` counting and checking in the relay, `MQ_SPEND_CAPS` and `MQ_IP_HASH_SECRET`. Ship in `observe` and read a week of `would_block` logs before `enforce`. | Unit: `done` frame parsing, fail-open, the message on block. Manual on preview with a $0.01 cap. |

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
- **One coordination point:** `projectForShare` (PR 5) reads block
  fields to strip private ones. If Team B adds a field that holds
  private or draft content (a per-paragraph *hidden* flag, for
  example), it must update `projectForShare` and its test in the same
  PR. PR 5 adds a test that fails when a block type has a field the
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
   - (PR 7 only) add `MQ_IP_HASH_SECRET` and `MQ_SPEND_CAPS=off`.
10. **Local:** `cd web && vercel env pull .env.local` (don't commit it).
11. **Migrate:** `cd web && pnpm db:migrate` (after PR 1 is merged; it
    uses `DATABASE_URL_UNPOOLED`). Run it again; it should report
    nothing to apply.
12. **Redeploy** production, because Vercel pins env vars at build time.

---

## 10. Open questions for the user

1. **Sync chats too?** This design syncs **notebooks only**.
   Conversations stay in the browser. Chats could sync the same way
   later, with a second jsonb table.
2. **Live or snapshot share links?** Live (recommended) shows the
   notebook as it is now, and later edits appear. A snapshot freezes it
   at share time, which is safer for something you hand in, but each
   link stores a copy.
3. ~~**Which sign-in methods?**~~ **Resolved (2026-12-17):** email
   one-time codes on Neon's shared sender **and** Google with our own
   OAuth client, both at launch. A custom email sender on our own
   domain (about $10/year for the domain, then Resend's free plan) is
   **later**, if codes go to spam or hit the rate limit.
4. **Spend caps:** turn them on at all? If so, are $10/day global,
   $2/day per account and $0.50/day per anonymous IP the right numbers?
   And should the global cap fail closed when the database is down?
5. **Data residency:** the data lives in the US (`aws-us-east-1`),
   because Neon has no Canadian region. Notebooks hold the questions
   people asked plus public government data. Is that acceptable for the
   school project, and does it need a privacy note?
6. ~~**Sign-in on preview deployments?**~~ **Resolved (2026-12-17):**
   off. Sign-in works on production and localhost only.
7. **Deleted notebooks:** delete for good (this design), or a 30-day
   trash?
8. **Limits:** are 2 MB per notebook and 200 notebooks per account the
   right caps?
9. ~~**Vercel plan?**~~ **Resolved (2026-12-17): Hobby.** The Node
   runtime keeps `maxDuration = 300`, the Hobby maximum. Hobby is for
   non-commercial use only, so a school project fits. Moving to Pro would be
   needed if MapleQuery ever became commercial.
