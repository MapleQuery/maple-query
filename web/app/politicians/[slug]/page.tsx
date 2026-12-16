"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, ExternalLink, Loader2 } from "lucide-react";
import { getPolitician } from "@/lib/api";
import type { PoliticianProfile, ProfileCategory, ProfileRecord } from "@/lib/types";
import {
  CATEGORY_ORDER,
  OFFICE_LABEL,
  STATUS_STYLE,
  money,
  recordDate,
  typeLabel,
} from "@/lib/politicians";
import { cn } from "@/lib/utils";

export default function PoliticianPage() {
  const params = useParams<{ slug: string }>();
  const slug = params?.slug ?? "";
  const [data, setData] = React.useState<PoliticianProfile | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!slug) return;
    const controller = new AbortController();
    getPolitician(slug, controller.signal)
      .then(setData)
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        setError((err as Error).message || "Failed to load profile");
      });
    return () => controller.abort();
  }, [slug]);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6">
      <Link
        href="/politicians"
        className="mb-6 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"
      >
        <ArrowLeft className="h-4 w-4" /> All leaders
      </Link>

      {error && (
        <div className="mb-6 rounded-lg border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
          {error}
        </div>
      )}
      {!data && !error && (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading profile…
        </div>
      )}
      {data && <Profile data={data} />}
    </main>
  );
}

function Profile({ data }: { data: PoliticianProfile }) {
  const { person } = data;
  return (
    <>
      <header className="mb-8">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-navy">
          {person.jurisdiction_name}
        </p>
        <h1 className="font-display text-3xl font-medium tracking-tight text-ink md:text-4xl">
          {person.display_name}
        </h1>
        <p className="mt-2 text-body">
          {person.current_title}
          {person.party ? ` · ${person.party}` : ""}
          {person.in_office_since ? ` · in office since ${person.in_office_since}` : ""}
        </p>
        {person.official_profile_url && (
          <a
            href={person.official_profile_url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex items-center gap-1 text-sm text-navy hover:underline"
          >
            Official page <ExternalLink className="h-3 w-3" />
          </a>
        )}
        {person.notes && <p className="mt-3 max-w-3xl text-sm text-muted">{person.notes}</p>}
      </header>

      {data.terms.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">
            Offices held
          </h2>
          <ul className="flex flex-wrap gap-2">
            {data.terms.map((t) => (
              <li key={t.term_id}>
                <a
                  href={t.source_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block rounded-lg border border-hairline bg-white px-3 py-2 text-sm hover:border-navy"
                >
                  <span className="font-medium text-ink">{t.title}</span>
                  {t.district ? <span className="text-muted"> · {t.district}</span> : null}
                  <span className="block font-mono text-[11px] text-muted">
                    {t.start_date} → {t.end_date ?? "present"}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="space-y-6">
        {CATEGORY_ORDER.map((c) => {
          const cat = data.categories[c];
          if (!cat) return null;
          return (
            <CategorySection
              key={c}
              category={c}
              cat={cat}
              totals={data.totals.filter((t) => t.category === c)}
              records={data.records[c] ?? []}
            />
          );
        })}
      </div>
    </>
  );
}

function StatusChip({ status }: { status: keyof typeof STATUS_STYLE }) {
  const s = STATUS_STYLE[status];
  return (
    <span className={cn("rounded px-2 py-0.5 text-[11px] font-medium", s.className)}>{s.label}</span>
  );
}

function CategorySection({
  category,
  cat,
  totals,
  records,
}: {
  category: string;
  cat: ProfileCategory;
  totals: PoliticianProfile["totals"];
  records: ProfileRecord[];
}) {
  return (
    <section id={category} className="rounded-xl border border-hairline bg-white p-5">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="font-display text-xl font-medium text-ink">{cat.label}</h2>
        <StatusChip status={cat.status} />
        {cat.records > 0 && (
          <span className="ml-auto font-mono text-[11px] text-muted">
            {cat.records.toLocaleString()} records
          </span>
        )}
      </div>

      <ul className="mb-4 space-y-1.5 text-sm">
        {cat.sources.map((s) => (
          <li key={s.source_key} className="flex flex-wrap items-baseline gap-x-2">
            <StatusChip status={s.status} />
            <a
              href={s.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-navy hover:underline"
            >
              {s.publisher}
            </a>
            {s.earliest_date && (
              <span className="font-mono text-[11px] text-muted">
                {s.earliest_date} → {s.latest_date}
              </span>
            )}
            {s.reason && <span className="w-full pl-1 text-xs text-muted">{s.reason}</span>}
          </li>
        ))}
      </ul>

      {totals.some((t) => t.total_cad) && (
        <div className="mb-4 flex flex-wrap gap-2">
          {totals
            .filter((t) => t.total_cad)
            .map((t) => (
              <div
                key={`${t.record_type}-${t.office}`}
                className="rounded-lg bg-surface-soft px-3 py-2 text-sm"
              >
                <span className="block text-[11px] capitalize text-muted">
                  {typeLabel(t.record_type)} {t.office ? OFFICE_LABEL[t.office] ?? "" : ""}
                </span>
                <span className="font-medium text-ink">{money(t.total_cad)}</span>
                <span className="block font-mono text-[10px] text-muted">
                  {t.summed_records} records · {t.first_date} → {t.last_date}
                </span>
              </div>
            ))}
        </div>
      )}

      {records.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="border-b border-hairline text-[11px] uppercase tracking-wide text-muted">
              <tr>
                <th className="py-2 pr-3 font-medium">Date</th>
                <th className="py-2 pr-3 font-medium">Type</th>
                <th className="py-2 pr-3 font-medium">Record</th>
                <th className="py-2 pr-3 text-right font-medium">Amount</th>
                <th className="py-2 font-medium">Source</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r, i) => (
                <tr key={`${r.source_url}-${i}`} className="border-b border-hairline/60 align-top">
                  <td className="whitespace-nowrap py-2 pr-3 font-mono text-[11px] text-muted">
                    {recordDate(r)}
                  </td>
                  <td className="py-2 pr-3 text-xs capitalize text-body">{typeLabel(r.record_type)}</td>
                  <td className="py-2 pr-3 text-ink">
                    {r.title}
                    {(r.counterparty || r.location) && (
                      <span className="block text-xs text-muted">
                        {[r.counterparty, r.location].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right text-ink">
                    {money(r.amount_cad)}
                    {r.is_cumulative && <span className="block text-[10px] text-muted">cumulative</span>}
                  </td>
                  <td className="py-2">
                    <a
                      href={r.source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-navy hover:underline"
                    >
                      {r.source_publisher} <ExternalLink className="h-3 w-3" />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {cat.records > records.length && (
            <p className="mt-2 text-xs text-muted">
              Showing the latest {records.length} of {cat.records.toLocaleString()}. Ask MapleQuery
              for the rest.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
