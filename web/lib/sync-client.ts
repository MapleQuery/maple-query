"use client";
/**
 * The page's sync engines (`lib/notebook-sync.ts`, `lib/conversation-sync.ts`),
 * wired to the browser: `/api/me` for the account, localStorage for the
 * copies, every local save (`onLocalSave`) marking an item for sync, and
 * a flush when the page is hidden and when it loads.
 */
import { accountId } from "./account";
import { AUTH_CHANGED } from "./auth-client";
import { ConversationSync } from "./conversation-sync";
import { NotebookSync } from "./notebook-sync";
import { conversations, notebooks, onLocalSave } from "./storage";

/** Fired on `window` when sync added or removed notebooks on this device. */
export const NOTEBOOKS_CHANGED = "mq:notebooks-changed";
/** The same for chats. */
export const CHATS_CHANGED = "mq:chats-changed";
/** A chat continued on two devices was split; detail `{id, forkId}`. */
export const CHAT_FORKED = "mq:chat-forked";

let nb: NotebookSync | null = null;
let chat: ConversationSync | null = null;

function fire(name: string, detail?: unknown) {
  window.dispatchEvent(detail === undefined ? new Event(name) : new CustomEvent(name, { detail }));
}

function start() {
  if (nb && chat) return;
  const base = { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init), account: accountId };
  nb = new NotebookSync({ ...base, local: notebooks, onListChanged: () => fire(NOTEBOOKS_CHANGED) });
  chat = new ConversationSync({
    ...base,
    local: conversations,
    onListChanged: () => fire(CHATS_CHANGED),
    onForked: (id, forkId) => fire(CHAT_FORKED, { id, forkId }),
  });
  if (typeof document === "undefined") return; // server render: no storage, no listeners
  onLocalSave((c, id, isNew) => void (c === "notebooks" ? nb : chat)?.changed(id, isNew));
  const flush = () => {
    void nb?.flush();
    void chat?.flush();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener(AUTH_CHANGED, flush);
  // A push interrupted by the last page close goes out now. Notebooks
  // first, so a chat's notebookId points at a notebook already there.
  void nb.flush().then(() => chat?.flush());
}

export function notebookSync(): NotebookSync {
  start();
  return nb!;
}

export function chatSync(): ConversationSync {
  start();
  return chat!;
}
