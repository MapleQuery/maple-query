"use client";
/**
 * What a reader of a shared notebook can do: download it (PDF, Word,
 * Markdown) or copy it into their own notebooks. The copy is the shared
 * projection, under a new id, in this browser (and their account, if
 * they're signed in: a new notebook syncs like any other).
 */
import * as React from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { downloadBlob } from "@/components/notebook/download";
import { exportNotebookAsMarkdown } from "@/components/notebook/export";
import { buildReport, documentTitle } from "@/lib/report";
import { notebooks, type StoredNotebook } from "@/lib/storage";
import { notebookSync } from "@/lib/sync-client";
import { uuid } from "@/lib/utils";

const BTN =
  "inline-flex min-h-9 items-center border border-ink bg-white px-3 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-60 [@media(pointer:coarse)]:min-h-11";

export function SharedActions({ notebook }: { notebook: StoredNotebook }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);

  const download = async (format: "md" | "pdf" | "docx") => {
    setBusy(true);
    try {
      if (format === "md") {
        downloadBlob(new Blob([exportNotebookAsMarkdown(notebook)], { type: "text/markdown" }), documentTitle(notebook), "md");
      } else {
        const report = buildReport(notebook);
        const blob =
          format === "pdf"
            ? await (await import("@/components/notebook/export-pdf")).exportNotebookAsPdf(report)
            : await (await import("@/components/notebook/export-docx")).exportNotebookAsDocx(report);
        downloadBlob(blob, report.title, format);
      }
    } catch {
      toast.show("Couldn't build the download.", "error");
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    notebookSync(); // a new notebook made while signed in syncs
    const now = new Date().toISOString();
    const id = uuid();
    // The `shared` marks stay: the copy's answers are the shared text, not an original.
    if (!notebooks.save({ ...notebook, id, createdAt: now, updatedAt: now })) {
      toast.show("Couldn't save the copy: this browser's storage is full.", "error");
      return;
    }
    router.push(`/notebook/${id}`);
  };

  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" className={BTN} onClick={copy}>
        Copy to my notebooks
      </button>
      <button type="button" className={BTN} disabled={busy} onClick={() => void download("pdf")}>
        PDF
      </button>
      <button type="button" className={BTN} disabled={busy} onClick={() => void download("docx")}>
        Word
      </button>
      <button type="button" className={BTN} disabled={busy} onClick={() => void download("md")}>
        Markdown
      </button>
    </div>
  );
}
