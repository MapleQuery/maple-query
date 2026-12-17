"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { listPoliticians } from "@/lib/api";
import type { PoliticianCard } from "@/lib/types";
import { CATEGORY_ORDER, CATEGORY_SHORT, STATUS_STYLE } from "@/lib/politicians";
import { ErrorNotice, PageHeader } from "@/components/ui/page";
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
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6 md:py-14">
      <PageHeader
        eyebrow="Leaders · on the record"
        aside={items.length ? `${items.length} profiles` : undefined}
        title="The Prime Minister and the premiers, on the record"
        lede="Expenses, contracts, votes, contribution totals and ethics disclosures, read weekly from government sources only. Every figure links to the government file it came from, and each profile says what its government does not publish."
      >
        <StatusLegend />
      </PageHeader>

      {error && (
        <ErrorNotice title="Couldn't load the profiles" className="mb-6">
          {error}
        </ErrorNotice>
      )}

      {(loading || items.length > 0) && (
      <ul className="grid border-l border-t border-ink sm:grid-cols-2 lg:grid-cols-3">
        {loading
          ? Array.from({ length: 6 }).map((_, i) => (
              <li key={i} className="h-[300px] border-b border-r border-ink bg-white/40 p-6">
                <div className="skeleton h-3 w-20" />
                <div className="skeleton mt-4 h-6 w-48" />
                <div className="skeleton mt-2 h-3 w-40" />
                <div className="mt-6 space-y-2.5">
                  {Array.from({ length: 6 }).map((__, j) => (
                    <div key={j} className="skeleton h-3 w-full" />
                  ))}
                </div>
              </li>
            ))
          : items.map((p, i) => <LeaderCard key={p.slug} p={p} n={i + 1} />)}
      </ul>
      )}
    </main>
  );
}

function LeaderCard({ p, n }: { p: PoliticianCard; n: number }) {
  return (
    <li className="border-b border-r border-ink">
      <Link
        href={`/politicians/${p.slug}`}
        className="group flex h-full flex-col bg-white/50 p-6 transition-colors hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy"
      >
        <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.14em]">
          <span className="text-coral">
            {String(n).padStart(2, "0")} · {p.jurisdiction_name}
          </span>
          <span className="text-muted">{p.level}</span>
        </div>
        <h2 className="mt-4 font-serif text-[1.6rem] font-light leading-tight text-ink group-hover:underline group-hover:decoration-coral group-hover:decoration-1 group-hover:underline-offset-4">
          {p.display_name}
        </h2>
        <p className="mt-1 text-sm leading-snug text-body">{p.current_title}</p>
        {p.party && <p className="text-sm leading-snug text-muted">{p.party}</p>}

        <dl className="mt-5 flex-1 divide-y divide-hairline border-y border-hairline">
          {CATEGORY_ORDER.map((c) => {
            const cat = p.categories[c];
            if (!cat) return null;
            const style = STATUS_STYLE[cat.status];
            return (
              <div
                key={c}
                className="flex items-center justify-between gap-3 py-1.5 text-[12.5px]"
                title={`${CATEGORY_SHORT[c]}: ${style.label}${cat.records ? ` (${cat.records} records)` : ""}`}
              >
                <dt className="text-body">{CATEGORY_SHORT[c]}</dt>
                <dd className={cn("flex items-center gap-1.5 tabular-nums text-[11px]", style.className)}>
                  {cat.records ? (
                    <span className="tabular-nums">{cat.records.toLocaleString()}</span>
                  ) : (
                    <span className="sr-only">{style.label}</span>
                  )}
                  <span aria-hidden="true" className={cn("h-2 w-2 rounded-full", style.dot)} />
                </dd>
              </div>
            );
          })}
        </dl>

        <div className="mt-4 flex items-center justify-between">
          <span className="font-mono text-[11px] text-muted">
            {p.records.toLocaleString()} records
          </span>
          <span className="label-caps inline-flex items-center gap-1 text-[10px] text-ink group-hover:text-coral">
            Profile
            <ArrowUpRight className="h-3 w-3" />
          </span>
        </div>
      </Link>
    </li>
  );
}

function StatusLegend() {
  const shown = ["ingested", "stale", "pending", "not_published", "blocked", "error"] as const;
  return (
    <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted">
      {shown.map((s) => (
        <li key={s} className="flex items-center gap-2">
          <span aria-hidden="true" className={cn("h-2 w-2 rounded-full", STATUS_STYLE[s].dot)} />
          {STATUS_STYLE[s].label}
        </li>
      ))}
    </ul>
  );
}
