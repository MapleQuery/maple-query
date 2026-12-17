/**
 * Chat sync: `DocSync` (lib/doc-sync.ts) with the chat policy
 * (docs/design/accounts-postgres.md §4 "Chats").
 *
 * A chat only grows: turns are appended, never edited. So when both
 * copies changed, the user messages decide, and nothing is ever asked
 * or lost:
 *
 * 1. One history is a prefix of the other (the other device is just
 *    behind): keep the longer one. `notebookId` is merged (whichever is
 *    set) and the title comes from the newer copy.
 * 2. Both added turns after a common prefix (continued on two devices
 *    offline): the account's copy stays the chat; this device's is saved
 *    as a new chat "… (continued on this device)".
 *
 * Stored answers keep their sources and coverage exactly as returned:
 * `migrateConversation` only fills in missing containers, and nothing
 * here rewrites `history` or `evidenceByTurnId`.
 */
import { DocSync, type DocPolicy, type SyncDeps } from "./doc-sync";
import type { StoredConversation } from "./storage";

/** Chats are saved once per finished turn, so there is nothing to coalesce. */
export const CHAT_PUSH_DELAY_MS = 300;

export function migrateConversation(raw: unknown): StoredConversation {
  const c = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<StoredConversation>;
  return {
    ...(c as StoredConversation),
    title: typeof c.title === "string" ? c.title : "Untitled conversation",
    history: Array.isArray(c.history) ? c.history : [],
    evidenceByTurnId: c.evidenceByTurnId && typeof c.evidenceByTurnId === "object" ? c.evidenceByTurnId : {},
  };
}

function questions(c: StoredConversation): string[] {
  return c.history.flatMap((m) => (m.role === "user" ? [m.content] : []));
}

function isPrefix(a: string[], b: string[]): boolean {
  return a.length <= b.length && a.every((q, i) => q === b[i]);
}

export function resolveChat(
  local: StoredConversation,
  server: StoredConversation,
  fresh: { id: string; now: string },
): { keep: StoredConversation; fork?: StoredConversation } {
  const mine = questions(local);
  const theirs = questions(server);
  const newer = local.updatedAt >= server.updatedAt ? local : server;
  if (isPrefix(theirs, mine)) {
    // The account is behind (or level): this device's copy wins.
    return { keep: { ...local, title: newer.title, notebookId: local.notebookId ?? server.notebookId } };
  }
  if (isPrefix(mine, theirs)) {
    return { keep: { ...server, title: newer.title, notebookId: server.notebookId ?? local.notebookId } };
  }
  return {
    keep: server,
    fork: {
      ...local,
      id: fresh.id,
      title: `${local.title} (continued on this device)`,
      createdAt: fresh.now,
      updatedAt: fresh.now,
    },
  };
}

export const CHAT_POLICY: DocPolicy<StoredConversation> = {
  kind: "conversations",
  debounceMs: CHAT_PUSH_DELAY_MS,
  migrate: migrateConversation,
  copyTitle: (t) => `${t} (continued on this device)`,
  resolve: resolveChat,
};

export class ConversationSync extends DocSync<StoredConversation> {
  constructor(deps: SyncDeps<StoredConversation>) {
    super(CHAT_POLICY, deps);
  }
}
