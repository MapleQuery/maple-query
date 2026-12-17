"use client";
/**
 * First sign-in on a browser with notebooks: "Add the 7 notebooks on
 * this device to your account?" (docs/design/accounts-postgres.md §4
 * "Importing localStorage notebooks on first sign-in"). Asking matters
 * on a shared computer, so nothing is added without a yes.
 *
 * "Not now" is remembered per account; the account menu keeps an "Add
 * notebooks from this device" entry (`ImportOfferButton`) for later.
 */
import * as React from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { accountId } from "@/lib/account";
import { AUTH_CHANGED } from "@/lib/auth-client";
import { notebookSync } from "@/lib/notebook-sync-client";
import type { IndexEntry } from "@/lib/storage";

const declinedKey = (acct: string) => `mq:sync:v1:import-declined:${acct}`;
export const OPEN_IMPORT = "mq:open-import";

function declined(acct: string): boolean {
  try {
    return window.localStorage.getItem(declinedKey(acct)) === "1";
  } catch {
    return false;
  }
}

const BTN =
  "inline-flex min-h-9 items-center justify-center border border-ink px-3 font-mono text-[11px] uppercase tracking-[0.12em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-60 [@media(pointer:coarse)]:min-h-11";

export function ImportOffer() {
  const toast = useToast();
  const [acct, setAcct] = React.useState<string | null>(null);
  const [items, setItems] = React.useState<IndexEntry[]>([]);
  const [open, setOpen] = React.useState(false);
  const [choosing, setChoosing] = React.useState(false);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let live = true;
    const check = async (force: boolean) => {
      const a = await accountId();
      if (!live) return;
      setAcct(a);
      if (!a) return setOpen(false);
      const pending = notebookSync().pendingImport();
      setItems(pending);
      setPicked(new Set(pending.map((p) => p.id)));
      setChoosing(false);
      setError(null);
      if (pending.length > 0 && (force || !declined(a))) setOpen(true);
    };
    void check(false);
    const onAuth = () => void check(false);
    const onOpen = () => void check(true);
    window.addEventListener(AUTH_CHANGED, onAuth);
    window.addEventListener(OPEN_IMPORT, onOpen);
    return () => {
      live = false;
      window.removeEventListener(AUTH_CHANGED, onAuth);
      window.removeEventListener(OPEN_IMPORT, onOpen);
    };
  }, []);

  const notNow = () => {
    if (acct) {
      try {
        window.localStorage.setItem(declinedKey(acct), "1");
      } catch {
        /* asked again next time: harmless */
      }
    }
    setOpen(false);
  };

  const add = async (ids: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const r = await notebookSync().importLocal(ids);
      setOpen(false);
      const parts = [`Added ${r.added} notebook${r.added === 1 ? "" : "s"} to your account`];
      if (r.conflicts) parts.push(`${r.conflicts} will ask which copy to keep when opened`);
      if (r.refused) parts.push(`${r.refused} stay on this device only (too large)`);
      toast.show(parts.join(". "), r.refused ? "info" : "success");
    } catch {
      // Nothing is lost: what wasn't added stays offered.
      setError("Couldn't reach your account. Your notebooks are still on this device; try again in a moment.");
      setItems(notebookSync().pendingImport());
    } finally {
      setBusy(false);
    }
  };

  const n = items.length;
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : notNow())}>
      <DialogContent className="max-w-md rounded-none sm:rounded-none">
        <DialogHeader>
          <DialogTitle className="font-sans text-xl font-light">
            Add the {n} notebook{n === 1 ? "" : "s"} on this device to your account?
          </DialogTitle>
          <DialogDescription className="text-[14px] leading-relaxed text-body">
            They&apos;ll sync to your other devices. Say no on a shared computer: they stay in this browser only. Chats stay on
            this device for now.
          </DialogDescription>
        </DialogHeader>
        {choosing && (
          <ul className="max-h-64 space-y-1 overflow-y-auto border border-hairline p-2">
            {items.map((it) => (
              <li key={it.id}>
                <label className="flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={picked.has(it.id)}
                    onChange={(e) =>
                      setPicked((p) => {
                        const next = new Set(p);
                        if (e.target.checked) next.add(it.id);
                        else next.delete(it.id);
                        return next;
                      })
                    }
                  />
                  <span className="line-clamp-1">{it.title}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p role="alert" className="text-sm text-error">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {choosing ? (
            <button
              type="button"
              disabled={busy || picked.size === 0}
              onClick={() => void add([...picked])}
              className={`${BTN} bg-ink text-white hover:bg-ink/90`}
            >
              {busy ? "Adding…" : `Add ${picked.size}`}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void add(items.map((i) => i.id))}
                className={`${BTN} bg-ink text-white hover:bg-ink/90`}
              >
                {busy ? "Adding…" : "Add all"}
              </button>
              <button type="button" disabled={busy} onClick={() => setChoosing(true)} className={`${BTN} bg-white text-ink hover:bg-ink hover:text-white`}>
                Choose…
              </button>
            </>
          )}
          <button type="button" disabled={busy} onClick={notNow} className={`${BTN} border-rule bg-white text-ink hover:border-ink`}>
            Not now
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
