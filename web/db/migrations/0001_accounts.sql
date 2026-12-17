-- 0001_accounts: optional accounts (docs/design/accounts-postgres.md, section 3).
-- Idempotent: safe to run twice (the runner also skips applied files).
-- Every CREATE carries IF NOT EXISTS; tests/migrations.test.ts enforces it.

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

-- The runner creates this table itself before reading it (bootstrap); it is
-- declared here too so the schema reads whole from the migrations.
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    text PRIMARY KEY,
  sha256      text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
