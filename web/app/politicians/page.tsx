"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { listPoliticians } from "@/lib/api";
import type { PoliticianCard } from "@/lib/types";
import { CATEGORY_ORDER, CATEGORY_SHORT, STATUS_STYLE } from "@/lib/politicians";
import { cn } from "@/lib/utils";

export default function PoliticiansPage() {
  const [items, setItems] = React.useState<PoliticianCard[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    listPoliticians(controller.signal)
      .then((r) => setItems(r.politicians))
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        setError((err as Error).message || "Failed to load profiles");
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, []);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6">
      <header className="mb-8">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-navy">
          Leaders
        </p>
        <h1 className="font-display text-3xl font-medium tracking-tight text-ink md:text-4xl">
          The Prime Minister and the premiers, on the record
        </h1>
        <p className="mt-3 max-w-2xl text-body">
          Expenses, contracts, votes, contribution totals and ethics disclosures,
          read weekly from government sources only. Every figure links to the
          government file it came from, and each profile says what its
          government does not publish.
        </p>
      </header>

      {error && (
        <div className="mb-6 rounded-lg border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
          {error}
        </div>
      )}

      {loading ? (
        <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <li key={i} className="h-48 animate-pulse rounded-xl border border-hairline bg-white/60" />
          ))}
        </ul>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {items.map((p) => (
            <li key={p.slug}>
              <Link
                href={`/politicians/${p.slug}`}
                className="group flex h-full flex-col rounded-xl border border-hairline bg-white p-5 transition-all hover:-translate-y-0.5 hover:border-navy hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
              >
                <span className="mb-2 w-fit rounded bg-navy/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-navy">
                  {p.jurisdiction_name}
                </span>
                <h3 className="font-display text-lg font-medium leading-snug text-ink">
                  {p.display_name}
                </h3>
                <p className="text-sm text-body">
                  {p.current_title}
                  {p.party ? ` · ${p.party}` : ""}
                </p>
                <ul className="mt-4 flex flex-1 flex-wrap content-start gap-1.5">
                  {CATEGORY_ORDER.map((c) => {
                    const cat = p.categories[c];
                    if (!cat) return null;
                    const style = STATUS_STYLE[cat.status];
                    return (
                      <li
                        key={c}
                        title={`${CATEGORY_SHORT[c]}: ${style.label}${cat.records ? ` (${cat.records} records)` : ""}`}
                        className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", style.className)}
                      >
                        {CATEGORY_SHORT[c]}
                      </li>
                    );
                  })}
                </ul>
                <div className="mt-4 flex items-center justify-between border-t border-hairline pt-3">
                  <span className="font-mono text-[10px] text-muted">
                    {p.records.toLocaleString()} records
                  </span>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-navy group-hover:underline">
                    Open
                    <ArrowUpRight className="h-3 w-3" />
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
