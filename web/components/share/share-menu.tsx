"use client";
/**
 * The owner's Share control in the notebook bar (signed in only):
 * create a read-only link, copy it, update the shared copy, revoke.
 *
 * The server stores only each token's hash, so it can't show a link
 * again: this browser keeps the tokens it was given
 * (`mq:shares:v1:<notebookId>`). A link made on another device is listed
 * (and can be revoked or updated) but not copied here.
 */
import * as React from "react";
import { Share2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { accountId } from "@/lib/account";
import { notebookSync } from "@/lib/sync-client";
import { cn } from "@/lib/utils";

interface ShareRow {
  id: string;
  createdAt: string;
  snapshotAt: string;
  revokedAt: string | null;
}

const tokensKey = (nb: string) => `mq:shares:v1:${nb}`;

function readTokens(nb: string): Record<string, string> {
  try {
    return JSON.parse(window.localStorage.getItem(tokensKey(nb)) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function keepToken(nb: string, id: string, token: string) {
  try {
    window.localStorage.setItem(tokensKey(nb), JSON.stringify({ ...readTokens(nb), [id]: token }));
  } catch {
    /* the link still works; it just can't be copied again here */
  }
}

const REASONS: Record<string, string> = {
  too_many_shares: "You have 50 active links. Revoke one to make another.",
  account_full: "Your account is full (100 MB).",
  too_large: "This notebook is too large to share (2 MB).",
  not_found: "This notebook isn't in your account yet.",
};

const BTN =
  "inline-flex min-h-8 items-center border border-ink bg-white px-2.5 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-60 [@media(pointer:coarse)]:min-h-11";

export function ShareMenu({ notebookId, disabled }: { notebookId: string; disabled?: boolean }) {
  const toast = useToast();
  const [signedIn, setSignedIn] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  /** undefined: loading; null: couldn't load. */
  const [rows, setRows] = React.useState<ShareRow[] | null | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let live = true;
    void accountId().then((a) => live && setSignedIn(!!a));
    return () => {
      live = false;
    };
  }, []);

  const refresh = React.useCallback(async () => {
    try {
      const res = await fetch(`/api/shares?notebookId=${encodeURIComponent(notebookId)}`, { cache: "no-store" });
      if (!res.ok) {
        setRows(null);
        return;
      }
      const active = ((await res.json()) as { items: ShareRow[] }).items.filter((r) => !r.revokedAt);
      // Forget tokens of links that no longer open (revoked here or elsewhere).
      const kept = Object.fromEntries(Object.entries(readTokens(notebookId)).filter(([id]) => active.some((r) => r.id === id)));
      try {
        if (Object.keys(kept).length) window.localStorage.setItem(tokensKey(notebookId), JSON.stringify(kept));
        else window.localStorage.removeItem(tokensKey(notebookId));
      } catch {
        /* nothing to tidy */
      }
      setRows(active);
    } catch {
      setRows(null);
    }
  }, [notebookId]);

  if (!signedIn) return null;

  /** The account must hold the latest copy: the server makes the snapshot from it. */
  const ensureSynced = async (): Promise<boolean> => {
    const sync = notebookSync();
    if (sync.status(notebookId).state === "local") {
      const r = await sync.importLocal([notebookId]);
      if (r.added === 0) return false;
    }
    await sync.push(notebookId);
    const s = sync.status(notebookId).state;
    return s === "synced";
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch {
      setError("Couldn't reach your account. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      if (!(await ensureSynced())) {
        setError("This notebook hasn't synced to your account yet, so it can't be shared. Try again in a moment.");
        return;
      }
      const res = await fetch("/api/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notebookId }),
      });
      const body = (await res.json()) as { id?: string; token?: string; url?: string; reason?: string };
      if (!res.ok || !body.id || !body.token || !body.url) {
        setError(REASONS[body.reason ?? ""] ?? "Couldn't make a link.");
        return;
      }
      keepToken(notebookId, body.id, body.token);
      await navigator.clipboard?.writeText(body.url).catch(() => {});
      toast.show("Link copied. Anyone with it can read this version of the notebook.", "success");
      await refresh();
    });

  const update = (id: string) =>
    run(async () => {
      if (!(await ensureSynced())) {
        setError("This notebook hasn't synced to your account yet. Try again in a moment.");
        return;
      }
      const res = await fetch(`/api/shares/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notebookId }),
      });
      if (!res.ok) setError("Couldn't update the shared copy.");
      else toast.show("Shared copy updated. The link shows this version now.", "success");
      await refresh();
    });

  const revoke = (id: string) =>
    run(async () => {
      const res = await fetch(`/api/shares/${id}`, { method: "DELETE" });
      if (!res.ok) setError("Couldn't revoke the link.");
      else toast.show("Link revoked. It now opens nothing.", "info");
      await refresh();
    });

  const tokens = open ? readTokens(notebookId) : {};
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" });

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          setRows(undefined);
          void refresh();
        }}
        className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-white px-3 py-2 text-sm font-medium text-ink hover:bg-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Share2 className="h-4 w-4" /> Share
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg rounded-none sm:rounded-none">
          <DialogHeader>
            <DialogTitle className="font-sans text-xl font-light">Share a read-only copy</DialogTitle>
            <DialogDescription className="text-[14px] leading-relaxed text-body">
              Anyone with the link can read the notebook as it is now, without hidden blocks or your original wording of
              edited answers. Later edits don&apos;t show until you update the shared copy.
            </DialogDescription>
          </DialogHeader>
          {rows === undefined ? (
            <p className="text-sm text-muted">Loading your links…</p>
          ) : rows === null ? (
            <p className="text-sm text-muted">Couldn&apos;t load your links.</p>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted">No active links.</p>
          ) : (
            <ul className="divide-y divide-hairline border-y border-hairline">
              {rows.map((r) => {
                const token = tokens[r.id];
                return (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span className="min-w-0 flex-1 text-[13px] text-muted">
                      Made {fmt(r.createdAt)}
                      {r.snapshotAt !== r.createdAt && ` · updated ${fmt(r.snapshotAt)}`}
                    </span>
                    {token ? (
                      <button
                        type="button"
                        className={BTN}
                        disabled={busy}
                        onClick={() =>
                          void navigator.clipboard
                            ?.writeText(`${window.location.origin}/s/${token}`)
                            .then(() => toast.show("Link copied.", "success"))
                        }
                      >
                        Copy link
                      </button>
                    ) : (
                      <span className="text-[12px] text-muted" title="Made on another device: only that device has the link.">
                        made elsewhere
                      </span>
                    )}
                    <button type="button" className={BTN} disabled={busy} onClick={() => void update(r.id)}>
                      Update shared copy
                    </button>
                    <button type="button" className={BTN} disabled={busy} onClick={() => void revoke(r.id)}>
                      Revoke
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {error && (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          )}
          <div>
            <button type="button" className={cn(BTN, "bg-ink text-white hover:bg-ink/90")} disabled={busy} onClick={() => void create()}>
              {busy ? "Working…" : "Create link"}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
