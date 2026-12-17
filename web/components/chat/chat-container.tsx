"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Message } from "@/components/evidence/message";
import { EvidenceRail } from "@/components/evidence/evidence-rail";
import { CostBadge } from "@/components/evidence/cost-badge";
import { ChatComposer } from "./chat-composer";
import { ConversationSwitcher } from "./conversation-switcher";
import { SuggestionChips } from "./suggestion-chips";
import { TurnActions } from "./turn-actions";
import { useChatStream } from "./use-chat-stream";
import {
  conversations,
  notebooks,
  type EvidenceCard,
  type StoredConversation,
} from "@/lib/storage";
import { addTurnsToNotebook, turnsFromConversation } from "@/lib/turn-to-block";
import { BookOpen, PanelRight } from "lucide-react";
import type { HistoryMessage, SuggestionT } from "@/lib/types";
import { appendUserTurn, isAtMessageCap } from "@/lib/history";
import { useToast } from "@/components/ui/toast";
import { truncate, uuid } from "@/lib/utils";
import { track } from "@/lib/analytics";
import { CHATS_CHANGED, CHAT_FORKED, chatSync } from "@/lib/sync-client";
import type { ServerSummary } from "@/lib/doc-sync";
import { SyncStatusLine, useSyncStatus } from "@/components/sync/sync-status";
import { TrashList } from "@/components/sync/trash-list";

const SUGGESTIONS = [
  "How much has grocery inflation outpaced overall inflation since 2020?",
  "Which provinces are building the most housing per capita?",
  "What percentage of Canadian exports go to the United States?",
  "Which departments gave the most in grants and contributions last year?",
];

export interface ChatContainerProps {
  conversationId: string;
  /** Question forwarded from a `?q=` link on the landing page. */
  initialQuestion?: string;
}

interface Turn {
  id: string;
  question: string;
  assistantText: string;
  cards: EvidenceCard[];
  meta?: { dollars: number; toolCalls: number; elapsedMs: number | null; cached: boolean };
  status: "complete" | "streaming" | "error";
  errorMessage?: string;
}

export function ChatContainer({
  conversationId,
  initialQuestion,
}: ChatContainerProps) {
  const router = useRouter();
  const toast = useToast();

  const [conversation, setConversation] = React.useState<StoredConversation | null>(null);
  const [turns, setTurns] = React.useState<Turn[]>([]);
  const [index, setIndex] = React.useState<
    { id: string; title: string; updatedAt: string }[]
  >([]);
  const [currentTurnId, setCurrentTurnId] = React.useState<string | null>(null);
  // Which turn's evidence the rail shows. Null follows the live turn.
  const [inspectedTurnId, setInspectedTurnId] = React.useState<string | null>(null);
  // Next-step offers for the latest turn only, and deliberately NOT in
  // `StoredConversation`. An offer decays: reloading a three-week-old
  // conversation and clicking a chip would scope a turn to packages
  // that may have been re-ingested. The scope is a preference rather
  // than a filter so it would not break — but the chip would be an
  // invitation to a worse turn than a fresh question, and everything
  // needed to re-ask (the answer, its evidence footer, the dataset
  // names) is still on screen.
  const [offers, setOffers] = React.useState<{
    turnId: string;
    items: SuggestionT[];
  } | null>(null);
  const threadRef = React.useRef<HTMLDivElement>(null);

  // Refresh conversation index whenever storage changes below.
  const refreshIndex = React.useCallback(() => {
    setIndex(conversations.list());
  }, []);

  /** Bumped when sync replaced this chat's stored copy: read it again. */
  const [reloadTick, setReloadTick] = React.useState(0);
  /** The account's chats this device hasn't got (signed in). */
  const [accountOnly, setAccountOnly] = React.useState<ServerSummary[]>([]);

  // Restore on mount / when conversationId changes.
  React.useEffect(() => {
    const stored = conversations.load(conversationId);
    refreshIndex();

    if (stored) {
      setConversation(stored);
      setTurns(
        turnsFromConversation(stored).map((t) => ({ ...t, status: "complete" as const })),
      );
    } else {
      const now = new Date().toISOString();
      const fresh: StoredConversation = {
        id: conversationId,
        title: "New conversation",
        createdAt: now,
        updatedAt: now,
        history: [],
        evidenceByTurnId: {},
      };
      setConversation(fresh);
      setTurns([]);
    }
    setCurrentTurnId(null);
    setInspectedTurnId(null);
  }, [conversationId, refreshIndex, reloadTick]);

  const linkedNotebook = React.useMemo(() => {
    const id = conversation?.notebookId;
    if (!id) return null;
    const nb = notebooks.load(id);
    return nb ? { id: nb.id, title: nb.title || "Untitled notebook" } : null;
  }, [conversation?.notebookId]);

  const linkNotebook = React.useCallback((nb: { id: string }) => {
    setConversation((prev) => {
      if (!prev || prev.notebookId === nb.id) return prev;
      const next = { ...prev, notebookId: nb.id };
      conversations.save(next);
      return next;
    });
  }, []);

  const conversationTitle =
    conversation && conversation.title !== "New conversation"
      ? conversation.title
      : truncate(turns[0]?.question ?? "Untitled notebook", 60);

  // The whole conversation as a notebook: every finished answer becomes
  // a block, in order, and the user lands in it.
  const openAsNotebook = () => {
    const done = turns.filter((t) => t.status === "complete" && t.assistantText);
    if (linkedNotebook) {
      router.push(`/notebook/${linkedNotebook.id}`);
      return;
    }
    if (done.length === 0) return;
    const nb = addTurnsToNotebook(
      done.map((t) => ({ question: t.question, assistantText: t.assistantText, cards: t.cards })),
      { newTitle: conversationTitle },
      { conversationId, title: conversationTitle },
    );
    linkNotebook(nb);
    track("chat_opened_as_notebook", { turns: done.length });
    router.push(`/notebook/${nb.id}`);
  };

  const { state, send, abort, reset } = useChatStream({
    conversationId,
    onDone: () => {
      // The stream reducer holds the final state; the persistence pass in the
      // effect below picks it up.
    },
  });

  // Signed in: bring this chat in line with the account's copy
  // (lib/doc-sync.ts `open`; chats merge by themselves, see
  // lib/conversation-sync.ts). Not while a turn streams: its save comes
  // after `done` and is pushed then.
  const streamingRef = React.useRef(false);
  React.useEffect(() => {
    streamingRef.current = state.status === "streaming";
  }, [state.status]);
  React.useEffect(() => {
    let live = true;
    void chatSync()
      .open(conversationId)
      .then((o) => {
        if (!live || streamingRef.current) return;
        if (o === "replaced" || o === "fetched") setReloadTick((n) => n + 1);
        if (o === "trashed") {
          toast.show("This chat is in Trash.", "info", {
            label: "Restore",
            onClick: () => void chatSync().restore(conversationId).then(() => setReloadTick((n) => n + 1)),
          });
        }
      });
    return () => {
      live = false;
    };
  }, [conversationId, toast]);

  // The chat list: this device's plus the account's not here yet.
  React.useEffect(() => {
    let live = true;
    const refresh = () =>
      void chatSync()
        .reconcile()
        .then((missing) => {
          if (!live) return;
          setAccountOnly(missing);
          refreshIndex();
        });
    refresh();
    const onForked = (e: Event) => {
      const { forkId } = (e as CustomEvent<{ id: string; forkId: string }>).detail;
      toast.show("This chat was continued on another device too. Your turns here are saved as a new chat.", "info", {
        label: "Open it",
        onClick: () => router.push(`/chat/${forkId}`),
      });
      setReloadTick((n) => n + 1);
    };
    window.addEventListener(CHATS_CHANGED, refresh);
    window.addEventListener(CHAT_FORKED, onForked);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener(CHATS_CHANGED, refresh);
      window.removeEventListener(CHAT_FORKED, onForked);
      window.removeEventListener("focus", refresh);
    };
  }, [refreshIndex, router, toast]);

  // Live-mirror the streaming turn into the visible thread.
  React.useEffect(() => {
    if (!currentTurnId) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === currentTurnId
          ? {
              ...t,
              assistantText: state.assistantText,
              cards: state.cards.map(cardToStored),
              status:
                state.status === "streaming"
                  ? "streaming"
                  : state.status === "error"
                    ? "error"
                    : "complete",
              errorMessage: state.error ?? undefined,
              meta: {
                dollars: state.dollars,
                toolCalls: state.toolCalls,
                elapsedMs: state.elapsedMs,
                cached: state.cached,
              },
            }
          : t,
      ),
    );

    if (state.suggestions.length > 0) {
      setOffers({ turnId: currentTurnId, items: state.suggestions });
    }

    // Persist once the turn terminates.
    if (state.status === "done" || state.status === "error") {
      persistConversation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    state.assistantText,
    state.cards,
    state.status,
    state.dollars,
    state.toolCalls,
    state.elapsedMs,
    state.cached,
    state.error,
    state.suggestions,
    currentTurnId,
  ]);

  React.useEffect(() => {
    // Scroll the thread to bottom on new content.
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, state.assistantText.length, state.cards.length]);

  const persistConversation = React.useCallback(() => {
    setConversation((prev) => {
      if (!prev) return prev;
      const nowIso = new Date().toISOString();
      const nextTurns = turns.map((t) =>
        t.id === currentTurnId
          ? {
              ...t,
              assistantText: state.assistantText,
              cards: state.cards.map(cardToStored),
              status:
                state.status === "streaming"
                  ? ("streaming" as const)
                  : state.status === "error"
                    ? ("error" as const)
                    : ("complete" as const),
              meta: {
                dollars: state.dollars,
                toolCalls: state.toolCalls,
                elapsedMs: state.elapsedMs,
                cached: state.cached,
              },
            }
          : t,
      );

      const history = buildHistoryFromTurns(nextTurns);
      const title =
        prev.title !== "New conversation" && prev.title
          ? prev.title
          : truncate(nextTurns[0]?.question ?? "New conversation", 60);

      const evidenceByTurnId: Record<string, EvidenceCard[]> = {};
      for (const t of nextTurns) evidenceByTurnId[t.id] = t.cards;

      // Append this turn's memory record (dedup by turn_id — the
      // persistence pass can fire more than once per turn), capped to
      // the server's ingest limit.
      const prevRecords = prev.turnRecords ?? [];
      const record = state.turnRecord as { turn_id?: unknown } | null;
      const alreadyStored =
        record != null &&
        prevRecords.some(
          (r) => (r as { turn_id?: unknown }).turn_id === record.turn_id,
        );
      const turnRecords =
        record != null && !alreadyStored
          ? [...prevRecords, record].slice(-50)
          : prevRecords;

      const next: StoredConversation = {
        ...prev,
        title,
        history,
        evidenceByTurnId,
        turnRecords,
        updatedAt: nowIso,
      };
      conversations.save(next);
      refreshIndex();
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentTurnId,
    state.assistantText,
    state.cards,
    state.status,
    state.dollars,
    state.toolCalls,
    state.elapsedMs,
    state.cached,
    state.turnRecord,
    turns,
    refreshIndex,
  ]);

  const handleSubmit = async (
    question: string,
    scopePackageIds: string[] = [],
  ) => {
    if (!conversation) return;
    const history = buildHistoryFromTurns(turns);
    if (isAtMessageCap(history)) {
      toast.show(
        "This conversation is at the 200-message cap. Start a new one.",
        "error",
      );
      return;
    }

    const turnId = uuid();
    setCurrentTurnId(turnId);
    setInspectedTurnId(null);
    // Offers belong to the turn that produced them; the next turn
    // starts with none.
    setOffers(null);
    setTurns((prev) => [
      ...prev,
      {
        id: turnId,
        question,
        assistantText: "",
        cards: [],
        status: "streaming",
      },
    ]);
    reset();

    track("chat_message_sent", {
      conversation_id: conversationId,
      turn_id: turnId,
      question_length: question.length,
      history_length: history.length,
      scoped: scopePackageIds.length > 0,
    });

    const nextHistory = appendUserTurn(history, question);
    await send(
      question,
      nextHistory,
      conversation.turnRecords ?? [],
      scopePackageIds,
    );
  };

  // Accepting an offer is an ordinary turn. The question is appended
  // verbatim as a user message rather than annotated as a UI action, so
  // the transcript reads like a conversation and the exported history
  // carries the real question rather than a reference to an affordance
  // that no longer exists.
  const handleAcceptSuggestion = (s: SuggestionT) => {
    void handleSubmit(s.question, s.package_ids);
  };

  const handleNewConversation = () => {
    abort();
    const id = uuid();
    router.push(`/chat/${id}`);
  };

  /** Signed in and in the account: to Trash (30 days). Otherwise removed from this device. */
  const handleDelete = async (id: string) => {
    const r = await chatSync().trash(id);
    if (r === "failed" || r === "conflict") {
      toast.show("Couldn't reach your account, so it wasn't deleted. Try again in a moment.", "error");
      return;
    }
    if (r === "trashed") toast.show("Moved to Trash. It stays there 30 days.", "info");
    refreshIndex();
    if (id === conversationId) {
      handleNewConversation();
    }
  };

  const railTurnId =
    inspectedTurnId ?? currentTurnId ?? turns[turns.length - 1]?.id ?? null;

  return (
    <div className="flex h-[calc(100vh-4rem)] min-h-0">
      <ConversationSwitcher
        currentId={conversationId}
        index={index}
        onNew={handleNewConversation}
        onDelete={(id) => void handleDelete(id)}
        accountOnly={accountOnly}
        footer={<TrashList kind="conversations" onRestored={(id) => router.push(`/chat/${id}`)} />}
      />

      <div className="flex min-w-0 flex-1 border-r border-hairline">
        <div className="flex min-w-0 flex-1 flex-col">
          {turns.length > 0 && (
            <div className="flex items-center gap-3 border-b border-hairline bg-canvas/80 px-4 py-2 backdrop-blur md:px-6 lg:px-8">
              <p className="min-w-0 flex-1 truncate font-serif text-[15px] text-ink">
                {conversationTitle}
              </p>
              <SyncStatusLine id={conversationId} kind="conversations" />
              <button
                type="button"
                onClick={openAsNotebook}
                disabled={
                  !linkedNotebook &&
                  !turns.some((t) => t.status === "complete" && t.assistantText)
                }
                className="inline-flex shrink-0 items-center gap-1.5 border border-ink bg-white px-2.5 py-1 text-xs font-medium text-ink hover:bg-ink hover:text-white disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
              >
                <BookOpen className="h-3.5 w-3.5" />
                Open in notebook
              </button>
            </div>
          )}
          <ChatTooLarge id={conversationId} onOpenAsNotebook={openAsNotebook} onNew={handleNewConversation} />
          <div
            ref={threadRef}
            className="flex-1 space-y-8 overflow-y-auto px-4 py-8 md:px-6 lg:px-8"
            aria-live="polite"
          >
            {turns.length === 0 && (
              <EmptyState />
            )}
            {turns.map((t) => (
              <React.Fragment key={t.id}>
                <Message role="user" content={t.question} />
                <Message
                  role="assistant"
                  content={t.assistantText}
                  streaming={t.status === "streaming"}
                  progress={t.id === currentTurnId ? state.progress : null}
                  meta={
                    t.status === "complete" && t.assistantText ? (
                      <div className="space-y-2">
                        {t.meta && (
                          <CostBadge
                            dollars={t.meta.dollars}
                            toolCalls={t.meta.toolCalls}
                            elapsedMs={t.meta.elapsedMs}
                            cached={t.meta.cached}
                          />
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <TurnActions
                            turn={{
                              question: t.question,
                              assistantText: t.assistantText,
                              cards: t.cards,
                            }}
                            linked={linkedNotebook}
                            conversationId={conversationId}
                            conversationTitle={conversationTitle}
                            onAdded={linkNotebook}
                          />
                          {t.cards.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setInspectedTurnId(t.id)}
                              aria-pressed={railTurnId === t.id}
                              className={`hidden items-center gap-1.5 border px-2.5 py-1 text-xs lg:inline-flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy ${
                                railTurnId === t.id
                                  ? "border-ink bg-ink text-white"
                                  : "border-hairline bg-white text-muted hover:text-ink"
                              }`}
                            >
                              <PanelRight className="h-3.5 w-3.5" />
                              {railTurnId === t.id ? "Showing evidence" : "Show evidence"}
                            </button>
                          )}
                        </div>
                      </div>
                    ) : t.meta && t.status === "error" ? (
                      <CostBadge
                        dollars={t.meta.dollars}
                        toolCalls={t.meta.toolCalls}
                        elapsedMs={t.meta.elapsedMs}
                        cached={t.meta.cached}
                      />
                    ) : undefined
                  }
                />
                {offers?.turnId === t.id &&
                  t.id === turns[turns.length - 1]?.id && (
                    // Latest turn only: an offer is about what to do
                    // next, and a chip eight messages up invites
                    // forking a thread the user has already moved past.
                    <SuggestionChips
                      items={offers.items}
                      disabled={state.status === "streaming"}
                      onAccept={handleAcceptSuggestion}
                    />
                  )}
                {t.status === "error" && (
                  <div role="alert" className="mx-auto w-full max-w-3xl border border-error/40 border-l-[3px] border-l-error bg-white px-4 py-3 text-sm text-error">
                    {t.errorMessage ?? "Something went wrong. Try again."}
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>

          <ChatComposer
            onSubmit={handleSubmit}
            onAbort={abort}
            streaming={state.status === "streaming"}
            suggestions={turns.length === 0 ? SUGGESTIONS : []}
            initialText={turns.length === 0 ? initialQuestion : undefined}
            autoFocus={turns.length === 0}
          />
        </div>
      </div>

      <aside className="hidden w-[420px] shrink-0 bg-surface-soft/50 lg:block">
        <EvidenceRail
          cards={
            turns.find((t) => t.id === railTurnId)?.cards.map(storedToCard) ??
            []
          }
          isStreaming={state.status === "streaming" && railTurnId === currentTurnId}
          cached={state.cached}
        />
      </aside>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="mx-auto max-w-2xl pt-10 text-center md:pt-16">
      <span className="stamp">Government sources only</span>
      <h1 className="mt-7 font-serif text-[2.1rem] font-light leading-tight tracking-[-0.015em] text-ink md:text-5xl">
        What do you want to know about Canada?
      </h1>
      <p className="mx-auto mt-4 max-w-xl leading-relaxed text-body">
        Ask in plain language. MapleQuery researches government sources
        only, checks every number against them, and says what its answer
        covers. The trace on the right shows each source as it is read.
      </p>
    </div>
  );
}

function cardToStored(c: import("@/components/evidence/evidence-rail").RailCard): EvidenceCard {
  return {
    id: c.id,
    kind: c.kind,
    payload: c,
    createdAt: new Date().toISOString(),
  };
}

function storedToCard(
  c: EvidenceCard,
): import("@/components/evidence/evidence-rail").RailCard {
  return c.payload as import("@/components/evidence/evidence-rail").RailCard;
}

function buildHistoryFromTurns(turns: Turn[]): HistoryMessage[] {
  const h: HistoryMessage[] = [];
  for (const t of turns) {
    h.push({ role: "user", content: t.question });
    if (t.assistantText) {
      h.push({ role: "assistant", content: t.assistantText });
    }
  }
  return h;
}

/**
 * A chat over 2 MB is quarantined, not dropped: it stays here, and the
 * person can carry its answers on in a notebook or start a new chat.
 */
function ChatTooLarge({ id, onOpenAsNotebook, onNew }: { id: string; onOpenAsNotebook: () => void; onNew: () => void }) {
  const s = useSyncStatus(id, "conversations");
  if (s.state !== "rejected" || s.reason !== "too_large") return null;
  return (
    <div role="status" className="border-b border-hairline bg-amber/10 px-4 py-2 text-sm text-ink md:px-6 lg:px-8">
      This chat is too long to sync to your account (2 MB); it stays on this device.{" "}
      <button type="button" onClick={onOpenAsNotebook} className="underline underline-offset-2 hover:text-coral">
        Open as notebook
      </button>{" "}
      or{" "}
      <button type="button" onClick={onNew} className="underline underline-offset-2 hover:text-coral">
        start a new chat
      </button>
      .
    </div>
  );
}
