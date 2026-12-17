"use client";

import * as React from "react";
import Link from "next/link";
import { Search, SearchX, ArrowUpRight, Loader2 } from "lucide-react";
import { EmptyState, ErrorNotice, PageHeader } from "@/components/ui/page";
import { Input } from "@/components/ui/input";
import { listDatasets } from "@/lib/api";
import { rememberDatasetTitles } from "@/lib/dataset-titles";
import type { DatasetSummary } from "@/lib/types";
import { cn, truncate } from "@/lib/utils";

export default function DatasetsPage() {
  const [q, setQ] = React.useState("");
  const [committedQ, setCommittedQ] = React.useState("");
  const [items, setItems] = React.useState<DatasetSummary[]>([]);
  const [total, setTotal] = React.useState<number | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const handle = setTimeout(() => setCommittedQ(q.trim()), 250);
    return () => clearTimeout(handle);
  }, [q]);

  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    listDatasets({
      q: committedQ || undefined,
      limit: 40,
      signal: controller.signal,
    })
      .then((r) => {
        setItems(r.datasets);
        setTotal(r.total);
        // Free fill for the title cache the chips elsewhere read from.
        rememberDatasetTitles(r.datasets);
      })
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        setError((err as Error).message || "Failed to load datasets");
        setItems([]);
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [committedQ]);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6 md:py-14">
      <PageHeader
        eyebrow="Corpus · open.canada.ca"
        aside={total != null ? `${total.toLocaleString()} datasets indexed` : undefined}
        title="Browse the datasets MapleQuery can cite"
        lede="Canadian federal open data, indexed by meaning and searchable by plain-language description. Open a dataset to see its columns, sample values and source files."
      >
        <div className="mt-8 grid border border-ink sm:grid-cols-2">
          <LiveSource
            href="https://www150.statcan.gc.ca/n1/en/type/data"
            title="+ 8,000 Statistics Canada tables, read live"
            body="Prices, GDP, population, housing, trade, government finance. Not listed here: Ask finds the right table at question time."
          />
          <LiveSource
            href="https://search.open.canada.ca/grants/"
            title="+ Full proactive-disclosure tables, read live"
            body="Every grant, contribution, contract over $10K, travel and hospitality claim on open.canada.ca."
            className="border-t border-ink sm:border-l sm:border-t-0"
          />
        </div>
      </PageHeader>

      <label className="mb-2 block">
        <span className="label-caps text-[10px] text-muted">Search the corpus</span>
        <span className="mt-2 flex items-center gap-3 border border-ink bg-white px-4 focus-within:ring-2 focus-within:ring-navy focus-within:ring-offset-2 focus-within:ring-offset-canvas">
          <Search className="h-4 w-4 shrink-0 text-ink" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Housing grants, IT contracts, immigration…"
            className="h-12 border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
          />
          {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted" />}
        </span>
      </label>
      <p className="mb-8 tabular-nums text-[11px] text-muted">
        {committedQ
          ? `Ranked by meaning for “${committedQ}”. Lower distance = closer match.`
          : "Showing the first 40. Search to rank by meaning."}
      </p>

      {error && (
        <ErrorNotice title="Couldn't load datasets" className="mb-6">
          {error}
        </ErrorNotice>
      )}

      {loading && items.length === 0 ? (
        <SkeletonList />
      ) : items.length === 0 ? (
        error ? null : (
          <EmptyState icon={SearchX} title={<>No datasets match &ldquo;{committedQ}&rdquo;</>}>
            Try a broader phrase, or ask the question directly: Ask also reads
            Statistics Canada tables that aren&apos;t listed here.
          </EmptyState>
        )
      ) : (
        <ol className={cn("border-t border-ink", loading && "opacity-60 transition-opacity")}>
          {items.map((d, i) => (
            <li key={d.package_id} className="border-b border-hairline">
              <Link
                href={`/datasets/${d.package_id}`}
                className="group grid gap-x-6 gap-y-2 py-5 transition-colors hover:bg-white/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy md:grid-cols-[3rem_minmax(0,1fr)_11rem] md:px-2"
              >
                <span className="hidden font-mono text-[11px] text-muted md:block md:pt-1.5">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0">
                  <h2 className="font-serif text-[1.3rem] font-medium leading-snug text-ink group-hover:underline group-hover:decoration-coral group-hover:decoration-1 group-hover:underline-offset-4">
                    {truncate(d.title || d.package_id, 120)}
                  </h2>
                  <p className="mt-1.5 line-clamp-2 max-w-3xl text-sm leading-relaxed text-body">
                    {d.summary || "No summary available."}
                  </p>
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px] text-muted md:flex-col md:items-end md:gap-1.5 md:pt-1.5 md:text-right">
                  <span className="uppercase tracking-[0.1em] text-ink">{d.grain ?? "dataset"}</span>
                  {typeof d.distance === "number" && (
                    <span title="Semantic distance to your search">d = {d.distance.toFixed(3)}</span>
                  )}
                  <span className="label-caps ml-auto inline-flex items-center gap-1 text-[10px] text-ink group-hover:text-coral md:ml-0 md:mt-auto">
                    Open <ArrowUpRight className="h-3 w-3" />
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </main>
  );
}

function LiveSource({
  href,
  title,
  body,
  className,
}: {
  href: string;
  title: string;
  body: string;
  className?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn("group block bg-white/60 px-5 py-4 transition-colors hover:bg-white", className)}
    >
      <span className="flex items-center justify-between gap-3 font-serif text-[17px] text-ink">
        {title}
        <ArrowUpRight className="h-4 w-4 shrink-0 text-muted group-hover:text-coral" />
      </span>
      <span className="mt-1 block text-[13px] leading-relaxed text-muted">{body}</span>
    </a>
  );
}

function SkeletonList() {
  return (
    <ol className="border-t border-ink" aria-busy="true" aria-label="Loading datasets">
      {Array.from({ length: 6 }).map((_, i) => (
        <li key={i} className="border-b border-hairline py-5 md:pl-[4.5rem]">
          <div className="skeleton h-5 w-2/3" />
          <div className="skeleton mt-3 h-3 w-full max-w-3xl" />
          <div className="skeleton mt-2 h-3 w-1/2" />
        </li>
      ))}
    </ol>
  );
}
