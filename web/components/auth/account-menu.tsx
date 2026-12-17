"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AUTH_CHANGED, announceAuthChange, authClient } from "@/lib/auth-client";
import { getMe, type Me } from "@/lib/account";
import { chatSync, notebookSync } from "@/lib/sync-client";
import { OPEN_IMPORT, describeItems, pendingImport } from "@/components/sync/import-offer";

/**
 * The masthead's account control: "Sign in" when signed out, the account
 * when signed in, and nothing at all when sign-in is off for this
 * deployment (previews) or /api/me can't be reached. Signing in is
 * optional; nothing else on the page waits for this.
 */
export function AccountMenu() {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const [me, setMe] = React.useState<Me | null>(null);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  /** Notebooks with changes the account hasn't got, found when signing out. */
  const [unsynced, setUnsynced] = React.useState(0);
  const [pending, setPending] = React.useState("");
  const ref = React.useRef<HTMLDivElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = React.useState<{ top: number; right: number } | null>(null);

  React.useEffect(() => {
    let live = true;
    // getMe's cache is dropped on AUTH_CHANGED (lib/account.ts) before this runs again.
    const load = () => void getMe().then((m) => live && setMe(m));
    load();
    window.addEventListener(AUTH_CHANGED, load);
    return () => {
      live = false;
      window.removeEventListener(AUTH_CHANGED, load);
    };
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!me || !me.enabled) return null;

  if (!me.user) {
    if (pathname.startsWith("/sign-in")) return null;
    return (
      <Link
        href={`/sign-in?next=${encodeURIComponent(pathname)}`}
        className="label-caps inline-flex h-9 items-center border border-ink px-3 text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
      >
        Sign in
      </Link>
    );
  }

  const user = me.user;
  /**
   * Signing out removes this account's synced notebooks from the browser
   * (another person may use it next). Unsynced changes are pushed first;
   * if that fails, the person chooses to wait or keep them here.
   */
  async function signOut(keepUnsynced = false) {
    setBusy(true);
    try {
      const engines = [notebookSync(), chatSync()];
      if (!keepUnsynced) {
        await engines[0].flush();
        await engines[1].flush();
        const left = engines.reduce((n, e) => n + e.unsynced(user.id).length, 0);
        if (left > 0) {
          setUnsynced(left);
          return;
        }
      }
      const { error } = await authClient.signOut();
      if (error) {
        console.warn("sign-out failed:", error.status ?? error.message);
        return;
      }
      for (const e of engines) e.signedOut(user.id);
      setUnsynced(0);
      setOpen(false);
      announceAuthChange();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAnchor({ top: r.bottom + 8, right: window.innerWidth - r.right });
          setOpen((o) => !o);
          setUnsynced(0);
          setPending(describeItems(pendingImport()));
        }}
        aria-expanded={open}
        aria-haspopup="menu"
        className="label-caps inline-flex h-9 items-center gap-2 border border-rule px-3 text-ink transition-colors hover:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
      >
        <span aria-hidden className="grid h-5 w-5 place-items-center rounded-full bg-ink text-[10px] text-white">
          {(user.name || user.email).slice(0, 1).toUpperCase()}
        </span>
        Account
      </button>
      {/* Portalled: the masthead is z-30, and workbench toolbars (z-40) would cover a menu inside it. */}
      {open && anchor && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{ top: anchor.top, right: anchor.right }}
          className="fixed z-50 w-64 border border-rule bg-canvas p-4 shadow-lg"
        >
          <p className="label-caps text-[10px] text-muted">Signed in as</p>
          <p className="mt-1 truncate text-[14px] text-ink" title={user.email}>
            {user.email}
          </p>
          <p className="mt-3 text-[13px] leading-relaxed text-muted">
            Notebooks and chats sync to your account. Signing out removes the synced copies from this browser.
          </p>
          <Link
            href="/account"
            role="menuitem"
            onClick={() => setOpen(false)}
            className="mt-2 inline-block text-[13px] text-ink underline underline-offset-2"
          >
            Export, privacy, delete account
          </Link>
          {pending && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                window.dispatchEvent(new Event(OPEN_IMPORT));
              }}
              className="label-caps mt-3 inline-flex h-9 w-full items-center justify-center border border-rule text-ink transition-colors hover:border-ink"
            >
              Add {pending} from this device
            </button>
          )}
          {unsynced > 0 ? (
            <div role="alert" className="mt-4 border-t border-hairline pt-3">
              <p className="text-[13px] leading-relaxed text-ink">
                {unsynced} notebook{unsynced === 1 ? " or chat has" : "s or chats have"} changes your account doesn&apos;t have yet.
              </p>
              <button
                type="button"
                onClick={() => void signOut()}
                disabled={busy}
                className="label-caps mt-3 inline-flex h-9 w-full items-center justify-center border border-ink text-ink transition-colors hover:bg-ink hover:text-white disabled:opacity-60"
              >
                {busy ? "Syncing…" : "Try syncing again"}
              </button>
              <button
                type="button"
                onClick={() => void signOut(true)}
                disabled={busy}
                className="label-caps mt-2 inline-flex h-9 w-full items-center justify-center border border-rule text-ink transition-colors hover:border-ink disabled:opacity-60"
              >
                Sign out, keep them here
              </button>
            </div>
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => void signOut()}
              disabled={busy}
              className="label-caps mt-4 inline-flex h-9 w-full items-center justify-center border border-ink text-ink transition-colors hover:bg-ink hover:text-white disabled:opacity-60"
            >
              {busy ? "Signing out…" : "Sign out"}
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
