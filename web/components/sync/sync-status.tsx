"use client";
/**
 * The notebook header's sync line and the conflict banner
 * (docs/design/accounts-postgres.md §4 "What the user sees", "Conflicts").
 */
import * as React from "react";
import { chatSync, notebookSync } from "@/lib/sync-client";
import type { DocSync, SyncedDoc, SyncStatus } from "@/lib/doc-sync";
import { cn } from "@/lib/utils";

type Kind = "notebooks" | "conversations";
function engine(kind: Kind): DocSync<SyncedDoc> {
  return (kind === "notebooks" ? notebookSync() : chatSync()) as unknown as DocSync<SyncedDoc>;
}

export function useSyncStatus(id: string, kind: Kind = "notebooks"): SyncStatus {
  const sync = engine(kind);
  const [status, setStatus] = React.useState<SyncStatus>(() => sync.status(id));
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the id changed: read its status once, then follow it
    setStatus(sync.status(id));
    return sync.subscribe(id, setStatus);
  }, [sync, id]);
  return status;
}

const REASONS: Record<string, string> = {
  too_large: "too large to sync (2 MB)",
  too_many_items: "account holds 200 of these",
  account_full: "account storage full (100 MB)",
  schema_downgrade: "made by a newer version; reload",
  title_too_long: "title too long",
  malformed: "couldn't be read",
};

function describe(s: SyncStatus): { text: string; tone: "muted" | "warn" | "ok" } | null {
  switch (s.state) {
    case "local":
      return { text: "Saved on this device", tone: "muted" };
    case "pending":
    case "syncing":
      return { text: "Syncing…", tone: "muted" };
    case "synced":
      return { text: "Synced", tone: "ok" };
    case "retrying":
      return { text: `Not synced · retrying in ${Math.round(s.retryInMs / 1000)} s`, tone: "warn" };
    case "paused":
      return { text: "Not synced · will retry after your next edit", tone: "warn" };
    case "rejected":
      return { text: `Not synced · ${REASONS[s.reason] ?? s.reason}`, tone: "warn" };
    case "conflict":
      return null; // the banner says it
  }
}

export function SyncStatusLine({ id, kind = "notebooks" }: { id: string; kind?: Kind }) {
  const s = useSyncStatus(id, kind);
  const d = describe(s);
  if (!d) return null;
  const at = s.state === "synced" && s.at ? new Date(s.at).toLocaleTimeString("en-CA", { timeStyle: "short" }) : undefined;
  return (
    <span
      role="status"
      title={at ? `Synced at ${at}` : undefined}
      className={cn("label-caps shrink-0 text-[10px]", d.tone === "warn" ? "text-error" : "text-muted")}
    >
      {d.text}
    </span>
  );
}

const BTN =
  "min-h-8 border border-ink bg-white px-2.5 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-60 [@media(pointer:coarse)]:min-h-11";

/**
 * "Changed on another device": nothing has been overwritten. The page
 * does the replacing (`onUseTheirs` gets the account's copy so the page
 * can put its own on the undo stack; `onKeptBoth` gets the copy's id).
 */
export function SyncConflictBanner({
  id,
  onUseTheirs,
  onKeptBoth,
}: {
  id: string;
  onUseTheirs: () => void;
  onKeptBoth: (copyId: string) => void;
}) {
  const s = useSyncStatus(id);
  const [busy, setBusy] = React.useState(false);
  if (s.state !== "conflict") return null;
  const sync = notebookSync();
  const when = new Date(s.server.updatedAt);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="alert" className="border-b border-hairline bg-amber/10 px-4 py-2 md:px-6">
      <p className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink">
        <span className="min-w-0 flex-1">
          This notebook was changed on another device
          {Number.isNaN(when.getTime()) ? "" : ` at ${when.toLocaleTimeString("en-CA", { timeStyle: "short" }).replace(/\.$/, "")}`}. Nothing
          has been overwritten; your edits here are kept on this device until you choose.
        </span>
        <button type="button" disabled={busy} className={BTN} onClick={() => void run(() => sync.keepMine(id))}>
          Keep mine
        </button>
        <button
          type="button"
          disabled={busy}
          className={BTN}
          onClick={() => void run(async () => onUseTheirs())}
        >
          Use theirs
        </button>
        <button
          type="button"
          disabled={busy}
          className={BTN}
          onClick={() =>
            void run(async () => {
              const copy = await sync.keepBoth(id);
              if (copy) onKeptBoth(copy);
            })
          }
        >
          Keep both
        </button>
      </p>
    </div>
  );
}
