/**
 * A shared notebook (docs/design/accounts-postgres.md §5): the snapshot
 * stored when the link was made or last updated, never the live
 * document. Revoked, trashed and unknown links are the same 404.
 * Headers (next.config.js): no-store, noindex, no-referrer.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SharedActions } from "@/components/share/shared-actions";
import { SharedReport } from "@/components/share/shared-report";
import { migrateNotebook } from "@/lib/notebook-schema";
import { buildReport } from "@/lib/report";
import { getDb } from "@/lib/server/db";
import { sha256Hex } from "@/lib/server/envelope";
import { createRepo } from "@/lib/server/repo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Shared notebook · MapleQuery",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export default async function SharedNotebookPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const db = getDb();
  if (!TOKEN.test(token) || !db) notFound();
  const shared = await createRepo(db).getSharedNotebook(sha256Hex(token));
  if (!shared) notFound();
  const notebook = migrateNotebook(shared.snapshot).notebook;
  const report = buildReport(notebook);
  const when = new Date(shared.snapshotAt).toLocaleDateString("en-CA", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "America/Toronto",
  });
  return (
    <div className="mx-auto w-full max-w-4xl px-3 pb-16 pt-6 md:px-6 md:pt-10">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="label-caps text-[10px] text-muted">Shared notebook · shared on {when} · read-only</p>
        <SharedActions notebook={notebook} />
      </div>
      <article className="border border-hairline bg-white px-4 py-8 sm:px-10 md:px-14 md:py-12">
        <header className="mb-8">
          <h1 className="font-sans text-3xl font-light leading-tight tracking-[-0.01em] text-ink">{report.title}</h1>
        </header>
        <SharedReport report={report} />
      </article>
      <p className="mt-4 text-[12px] text-muted">
        A copy made by its owner. Figures cite their government sources; follow the links to check them.
      </p>
    </div>
  );
}
