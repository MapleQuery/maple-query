Last updated: 2026-12-17

# Security bars

## Source surface

- All in-scope source APIs are **public and read-only**. We never
  authenticate to a source. If a future source requires auth, it
  needs explicit design review before adoption.
- We never write back to a source. The pipeline is one-way.

## Service identity

- Each service runs as its own identity with the minimum permissions
  it needs.
- Broad project-level roles (`roles/editor`, `roles/owner`) are
  forbidden.
- No long-lived service-account keys. Workload identity only.

## Secrets

- No inline secrets. Anything sensitive is read at runtime from a
  secret store.
- Secrets are never logged. Structured-logging setup must strip values
  for known sensitive field names.

- Web app secrets live in Vercel's encrypted environment variables
  (marked Sensitive), which is the web app's secret store. Database
  credentials (`DATABASE_URL*`, `PG*`) are injected there by the Neon
  integration. `web/next.config.js` fails the build if a `NEXT_PUBLIC_`
  name looks like a secret or a database setting.

## Storage

- Buckets are non-public. No `allUsers` bindings, no public objects.
- Per-object ACLs are disabled in favour of bucket-level access.
- IAM bindings are checked in (infrastructure-as-code); ad-hoc console
  grants are forbidden.
- Postgres (Neon, accounts): reachable only with the credentials above.
  Its settings are written down in [INFRA](INFRA.md#neon-postgres-web-accounts)
  and its schema changes are checked-in migrations. All SQL on user data
  goes through `web/lib/server/repo.ts`, and every statement is scoped to
  the owner; a structural test enforces it
  ([web](services/web.md#database-accounts)).

## User data (web accounts)

Design: [accounts-postgres](design/accounts-postgres.md#6-security-and-privacy).

- **What is stored.** Neon Auth keeps email, name, email-verified flag
  and sessions (token, expiry, IP address, user agent) in the
  `neon_auth` schema. Our `app_users` maps that user to an opaque id.
  Notebooks, chats and share snapshots have tables but nothing writes
  them yet. Data sits in `aws-us-east-1`.
- **Sign-in.** Email one-time codes only. Email + password is disabled
  in Neon Auth (a password sign-up could otherwise claim someone else's
  address before they sign in). Trusted domains:
  `https://maple-query.vercel.app` and localhost. Sign-in is off on
  preview deployments.
- **Sessions.** HttpOnly, Secure, signed cookies (`NEON_AUTH_COOKIE_SECRET`,
  server-only, Sensitive in Vercel). Better Auth cookies are
  `SameSite=Lax`; Neon Auth rejects requests from untrusted origins (403).
- **Identity to the agent.** `X-MQ-User` is set only by the server
  relay from the session, never copied from the browser; the bearer
  token is what makes upstream trust it. A test pins this.
- **Ownership.** Every statement on user tables filters by the owner,
  enforced by a structural test ([web](services/web.md#database-accounts)).
- **Logs** carry opaque ids and reasons, never emails, tokens or
  document contents.

## Dependencies

- New outbound dependencies are reviewed and noted in the PR
  description.
- Prefer well-known, well-maintained libraries over new unknowns.
- Direct dependencies are pinned; the resolved lockfile is committed.
