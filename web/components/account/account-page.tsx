"use client";
/**
 * Export all, what's stored (the privacy note) and Delete my account.
 * Deleting runs on the server (lib/server/account-api.ts); this page then
 * removes the account's synced copies from this browser and signs out.
 */
import * as React from "react";
import Link from "next/link";
import { downloadBlob } from "@/components/notebook/download";
import { cn } from "@/lib/utils";
import { accountId } from "@/lib/account";
import { announceAuthChange, authClient } from "@/lib/auth-client";
import { exportAll, type LocalItem } from "@/lib/export-all";
import { conversations, notebooks } from "@/lib/storage";
import { readSync, type SyncKind } from "@/lib/sync-state";
import { chatSync, notebookSync } from "@/lib/sync-client";

const BTN =
  "label-caps inline-flex h-10 items-center border border-ink px-4 text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-not-allowed disabled:opacity-50";

function localItems(kind: SyncKind, acct: string | null): LocalItem[] {
  const store = kind === "notebooks" ? notebooks : conversations;
  const out: LocalItem[] = [];
  for (const { id } of store.list()) {
    const doc = store.load(id);
    if (!doc) continue;
    const rec = readSync(kind, id);
    const synced = !!rec && rec.owner === acct && !rec.dirty && rec.baseRevision !== null;
    out.push({ id, doc, unsynced: !synced });
  }
  return out;
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function Section({ id, title, children }: { id?: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="border-t border-rule pt-6">
      <h2 className="font-sans text-xl font-light text-ink">{title}</h2>
      <div className="mt-3 space-y-3 text-[15px] leading-relaxed text-body">{children}</div>
    </section>
  );
}

export function AccountPage({ email }: { email: string }) {
  const [exporting, setExporting] = React.useState<string | null>(null);
  const [exportError, setExportError] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState("");
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  const [deleted, setDeleted] = React.useState(false);

  const runExport = async () => {
    setExportError(null);
    setExporting("Collecting…");
    try {
      const acct = await accountId();
      const file = await exportAll({
        get: getJson,
        local: (k) => localItems(k, acct),
        onProgress: (d, t) => setExporting(`${d} of ${t}…`),
      });
      const date = file.exportedAt.slice(0, 10);
      downloadBlob(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }), "", "json", `maplequery-export-${date}.json`);
    } catch {
      setExportError("Couldn't reach your account, so nothing was downloaded. Try again in a moment.");
    } finally {
      setExporting(null);
    }
  };

  const matches = confirm.trim().toLowerCase() === email.trim().toLowerCase();

  const runDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const acct = await accountId();
      const res = await fetch("/api/account/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm }),
      });
      if (res.status === 502) {
        setDeleteError(
          "Your notebooks, chats and share links are deleted, but removing your sign-in didn't finish. Press Delete again to finish it.",
        );
        return;
      }
      if (!res.ok && res.status !== 401) {
        setDeleteError("Couldn't delete your account. Nothing was changed; try again in a moment.");
        return;
      }
      // Step 4: this browser's synced copies go; changes the account never had stay here.
      if (acct) for (const e of [notebookSync(), chatSync()]) e.signedOut(acct);
      await authClient.signOut().catch(() => undefined);
      announceAuthChange();
      // No router.refresh(): this page would redirect to sign-in before the confirmation shows.
      setDeleted(true);
    } catch {
      setDeleteError("Couldn't reach the server. Nothing was changed; try again in a moment.");
    } finally {
      setDeleting(false);
    }
  };

  if (deleted) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-14 md:py-20">
        <h1 className="font-serif text-[2.25rem] font-light leading-[1.08] text-ink">Your account is deleted</h1>
        <p className="mt-4 text-[16px] leading-relaxed text-body">
          Its notebooks, chats and share links are gone, and you&apos;re signed out. Anything this browser had that
          wasn&apos;t in the account is still here.
        </p>
        <Link href="/" className={cn(BTN, "mt-8")}>
          Back to MapleQuery
        </Link>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-2xl px-4 py-14 md:py-20">
      <p className="label-caps text-[10px] text-muted">Account</p>
      <h1 className="mt-4 font-serif text-[2.25rem] font-light leading-[1.08] tracking-[-0.015em] text-ink">
        Your account
      </h1>
      <p className="mt-3 text-[15px] text-muted">Signed in as {email}</p>

      <div className="mt-10 space-y-10">
        <Section title="Export all">
          <p>
            One JSON file of every notebook and chat: the ones in your account (Trash included) and the ones only on
            this device.
          </p>
          <button type="button" className={BTN} disabled={!!exporting} onClick={() => void runExport()}>
            {exporting ?? "Download everything"}
          </button>
          {exportError && (
            <p role="alert" className="text-sm text-error">
              {exportError}
            </p>
          )}
        </Section>

        <Section id="privacy" title="What's stored, and where">
          <ul className="list-disc space-y-2 pl-5">
            <li>
              <strong className="font-medium text-ink">Where:</strong> a Postgres database at Neon, in the United States
              (AWS us-east-1). Sign-in is run by Neon Auth in the same place.
            </li>
            <li>
              <strong className="font-medium text-ink">Your sign-in:</strong> your email address (and your name and
              picture if you sign in with Google), and your sessions, which record the IP address and browser they came
              from.
            </li>
            <li>
              <strong className="font-medium text-ink">Your work:</strong> your notebooks and chats as you saved them,
              including the answers and the evidence they cite, and the snapshots behind your share links.
            </li>
            <li>
              <strong className="font-medium text-ink">Trash:</strong> deleted notebooks and chats stay in Trash for 30
              days, where you can restore them, then they&apos;re deleted for good.
            </li>
            <li>
              <strong className="font-medium text-ink">Signed out</strong>, nothing is stored on a server: notebooks and
              chats stay in your browser.
            </li>
          </ul>
        </Section>

        <Section title="Delete my account">
          <p>
            This deletes your account, every notebook and chat in it (Trash included), and every share link, right
            away. It can&apos;t be undone; download everything first if you want a copy. The database&apos;s restore
            history keeps deleted rows for up to 6 hours, then they&apos;re gone from it too. Notebooks and chats this
            browser has that the account doesn&apos;t stay here.
          </p>
          <label className="block">
            <span className="text-[13px] text-muted">Type your email address to confirm</span>
            <input
              type="email"
              autoComplete="off"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="mt-1 block w-full max-w-sm border border-rule bg-white px-3 py-2 text-[15px] text-ink focus:border-ink focus:outline-none"
            />
          </label>
          <button
            type="button"
            className={cn(BTN, "border-error text-error hover:bg-error hover:text-white")}
            disabled={!matches || deleting}
            onClick={() => void runDelete()}
          >
            {deleting ? "Deleting…" : "Delete my account"}
          </button>
          {deleteError && (
            <p role="alert" className="text-sm text-error">
              {deleteError}
            </p>
          )}
        </Section>
      </div>
    </main>
  );
}
