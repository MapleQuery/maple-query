"use client";
/**
 * First sign-in on a browser with notebooks or chats: "Add the 7
 * notebooks and 12 chats on this device to your account?" (docs/design/accounts-postgres.md §4
 * "Importing localStorage notebooks on first sign-in"). Asking matters
 * on a shared computer, so nothing is added without a yes.
 *
 * "Not now" is remembered per account; the account menu keeps an "Add
 * N items from this device" entry for later. Notebooks are added before
 * chats, so a chat's notebook link points at a notebook already there.
 */
import * as React from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { accountId } from "@/lib/account";
import { AUTH_CHANGED } from "@/lib/auth-client";
import { chatSync, notebookSync } from "@/lib/sync-client";

type Item = { kind: "notebooks" | "conversations"; id: string; title: string };
const keyOf = (it: Item) => `${it.kind}:${it.id}`;

/** What this device holds that no account has. */
export function pendingImport(): Item[] {
  return [
    ...notebookSync().pendingImport().map((e) => ({ kind: "notebooks" as const, id: e.id, title: e.title })),
    ...chatSync().pendingImport().map((e) => ({ kind: "conversations" as const, id: e.id, title: e.title })),
  ];
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

export function describeItems(items: Item[]): string {
  const nb = items.filter((i) => i.kind === "notebooks").length;
  const ch = items.length - nb;
  return [nb && plural(nb, "notebook", "notebooks"), ch && plural(ch, "chat", "chats")].filter(Boolean).join(" and ");
}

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
  const [items, setItems] = React.useState<Item[]>([]);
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
      const pending = pendingImport();
      setItems(pending);
      setPicked(new Set(pending.map(keyOf)));
      setChoosing(false);
      setError(null);
      if (pending.length > 0 && (force || !declined(a))) {
        // Not before the page has hydrated: a modal marks the rest of the
        // page aria-hidden, which would not match the server's HTML.
        const show = () => live && setOpen(true);
        if (force) show();
        else if ("requestIdleCallback" in window) window.requestIdleCallback(show, { timeout: 3000 });
        else setTimeout(show, 1000);
      }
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

  const add = async (chosen: Item[]) => {
    setBusy(true);
    setError(null);
    try {
      const a = await notebookSync().importLocal(chosen.filter((i) => i.kind === "notebooks").map((i) => i.id));
      const b = await chatSync().importLocal(chosen.filter((i) => i.kind === "conversations").map((i) => i.id));
      const r = { added: a.added + b.added, conflicts: a.conflicts + b.conflicts, refused: a.refused + b.refused };
      setOpen(false);
      const added = [a.added && plural(a.added, "notebook", "notebooks"), b.added && plural(b.added, "chat", "chats")].filter(Boolean);
      const parts = [added.length ? `Added ${added.join(" and ")} to your account` : "Nothing new to add"];
      if (r.conflicts) parts.push(`${r.conflicts} will ask which copy to keep when opened`);
      if (r.refused) parts.push(`${r.refused} stay on this device only (too large)`);
      toast.show(parts.join(". "), r.refused ? "info" : "success");
    } catch {
      // Nothing is lost: what wasn't added stays offered.
      setError("Couldn't reach your account. Everything is still on this device; try again in a moment.");
      setItems(pendingImport());
    } finally {
      setBusy(false);
    }
  };

  const what = describeItems(items);
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : notNow())}>
      <DialogContent className="max-w-md rounded-none sm:rounded-none">
        <DialogHeader>
          <DialogTitle className="font-sans text-xl font-light">
            Add the {what} on this device to your account?
          </DialogTitle>
          <DialogDescription className="text-[14px] leading-relaxed text-body">
            They&apos;ll sync to your other devices. Say no on a shared computer: they stay in this browser only.
          </DialogDescription>
        </DialogHeader>
        {choosing && (
          <ul className="max-h-64 space-y-1 overflow-y-auto border border-hairline p-2">
            {items.map((it) => (
              <li key={keyOf(it)}>
                <label className="flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={picked.has(keyOf(it))}
                    onChange={(e) =>
                      setPicked((p) => {
                        const next = new Set(p);
                        if (e.target.checked) next.add(keyOf(it));
                        else next.delete(keyOf(it));
                        return next;
                      })
                    }
                  />
                  <span className="line-clamp-1">{it.title}</span>
                  <span className="ml-auto shrink-0 text-[11px] text-muted">{it.kind === "notebooks" ? "notebook" : "chat"}</span>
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
              onClick={() => void add(items.filter((i) => picked.has(keyOf(i))))}
              className={`${BTN} bg-ink text-white hover:bg-ink/90`}
            >
              {busy ? "Adding…" : `Add ${picked.size}`}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void add(items)}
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
