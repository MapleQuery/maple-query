"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { getPolitician } from "@/lib/api";
import type { PoliticianProfile, ProfileCategory, ProfileRecord } from "@/lib/types";
import {
  CATEGORY_ORDER,
  CATEGORY_SHORT,
  OFFICE_LABEL,
  STATUS_STYLE,
  money,
  recordDate,
  typeLabel,
} from "@/lib/politicians";
import { ErrorNotice, PageHeader, SectionHeading, StatTile } from "@/components/ui/page";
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
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6 md:py-14">
      <Link
        href="/politicians"
        className="label-caps mb-6 inline-flex items-center gap-1.5 text-[10px] text-muted hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> All leaders
      </Link>

      {error && (
        <ErrorNotice title="Couldn't load this profile" className="mb-6">
          {error}
        </ErrorNotice>
      )}
      {!data && !error && <ProfileSkeleton />}
      {data && <Profile data={data} />}
    </main>
  );
}

function ProfileSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading profile">
      <div className="rule-double">
        <div className="skeleton h-3 w-32" />
      </div>
      <div className="skeleton mt-8 h-12 w-80 max-w-full" />
      <div className="skeleton mt-4 h-4 w-96 max-w-full" />
      <div className="mt-10 grid gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="skeleton h-20" />
        ))}
      </div>
      <div className="skeleton mt-12 h-64" />
    </div>
  );
}

function Profile({ data }: { data: PoliticianProfile }) {
  const { person } = data;
  const cats = CATEGORY_ORDER.filter((c) => data.categories[c]);
  const published = cats.filter((c) => data.categories[c].status === "ingested").length;
  const totalRecords = cats.reduce((n, c) => n + (data.categories[c].records || 0), 0);
  const latest = cats
    .map((c) => data.categories[c].latest_date)
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);

  return (
    <>
      <PageHeader
        eyebrow={`Profile · ${person.jurisdiction_name}`}
        aside="Government sources only"
        title={person.display_name}
        lede={
          <>
            <p>
              {person.current_title}
              {person.party ? ` · ${person.party}` : ""}
            </p>
            {person.notes && <p className="mt-2 text-sm text-muted">{person.notes}</p>}
          </>
        }
        actions={
          person.official_profile_url ? (
            <a
              href={person.official_profile_url}
              target="_blank"
              rel="noopener noreferrer"
              className="label-caps inline-flex h-10 items-center gap-1.5 border border-ink px-4 text-ink transition-colors hover:bg-ink hover:text-white"
            >
              Official page <ExternalLink className="h-3.5 w-3.5" />
            </a>
          ) : undefined
        }
      >
        <div className="mt-8 grid grid-cols-2 gap-px border border-hairline bg-hairline md:grid-cols-4">
          <StatTile className="border-0" label="Records" value={totalRecords.toLocaleString()} note="across every category" />
          <StatTile
            className="border-0"
            label="Categories published"
            value={`${published} of ${cats.length}`}
            note={published < cats.length ? "the rest say why below" : "every category"}
          />
          <StatTile
            className="border-0"
            label="In office since"
            value={person.in_office_since ? person.in_office_since.slice(0, 4) : "n/a"}
            note={person.in_office_since ?? undefined}
          />
          <StatTile className="border-0" label="Latest record" value={latest ? latest.slice(0, 7) : "n/a"} note={latest} />
        </div>
      </PageHeader>

      <div className="grid gap-10 lg:grid-cols-[200px_minmax(0,1fr)]">
        <nav aria-label="Sections" className="hidden lg:block">
          <ol className="sticky top-24 space-y-0.5 border-l border-hairline">
            {data.terms.length > 0 && (
              <li>
                <a href="#offices" className="block border-l-2 border-transparent py-1.5 pl-3 -ml-px text-[13px] text-muted hover:border-ink hover:text-ink">
                  Offices held
                </a>
              </li>
            )}
            {cats.map((c) => (
              <li key={c}>
                <a
                  href={`#${c}`}
                  className="-ml-px flex items-center justify-between gap-2 border-l-2 border-transparent py-1.5 pl-3 text-[13px] text-muted hover:border-ink hover:text-ink"
                >
                  {CATEGORY_SHORT[c] ?? data.categories[c].label}
                  <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_STYLE[data.categories[c].status].dot)} />
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="min-w-0 space-y-14">
          {data.terms.length > 0 && (
            <section id="offices" className="scroll-mt-24">
              <SectionHeading title="Offices held" />
              <ul className="divide-y divide-hairline">
                {data.terms.map((t) => (
                  <li key={t.term_id}>
                    <a
                      href={t.source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3"
                    >
                      <span className="text-[15px] text-ink group-hover:underline">
                        {t.title}
                        {t.district ? <span className="text-muted"> · {t.district}</span> : null}
                      </span>
                      <span className="font-mono text-[11px] text-muted">
                        {t.start_date} → {t.end_date ?? "present"}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {cats.map((c, i) => (
            <CategorySection
              key={c}
              folio={String(i + 1).padStart(2, "0")}
              category={c}
              cat={data.categories[c]}
              totals={data.totals.filter((t) => t.category === c)}
              records={data.records[c] ?? []}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function StatusChip({ status }: { status: keyof typeof STATUS_STYLE }) {
  const s = STATUS_STYLE[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-[11px]", s.className)}>
      <span aria-hidden="true" className={cn("h-2 w-2 rounded-full", s.dot)} />
      {s.label}
    </span>
  );
}

function CategorySection({
  folio,
  category,
  cat,
  totals,
  records,
}: {
  folio: string;
  category: string;
  cat: ProfileCategory;
  totals: PoliticianProfile["totals"];
  records: ProfileRecord[];
}) {
  // Sources are numbered like footnotes; each record cites its number.
  const noteOf = new Map(cat.sources.map((s, i) => [s.source_key, i + 1]));
  return (
    <section id={category} className="scroll-mt-24">
      <SectionHeading
        folio={folio}
        title={cat.label}
        meta={
          <>
            <StatusChip status={cat.status} />
            {cat.records > 0 && (
              <span className="font-mono text-[11px] text-muted">
                {cat.records.toLocaleString()} records
              </span>
            )}
          </>
        }
      />

      <ol className="mt-4 space-y-2 text-sm">
        {cat.sources.map((s, i) => (
          <li key={s.source_key} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-1">
            <span className="footnote-ref pt-2 align-baseline">[{i + 1}]</span>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <a
                href={s.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-navy underline decoration-navy/30 underline-offset-[3px] hover:decoration-navy"
              >
                {s.publisher}
              </a>
              <StatusChip status={s.status} />
              {s.earliest_date && (
                <span className="font-mono text-[11px] text-muted">
                  {s.earliest_date} → {s.latest_date}
                </span>
              )}
              {s.reason && <span className="w-full text-xs leading-relaxed text-muted">{s.reason}</span>}
            </div>
          </li>
        ))}
      </ol>

      {totals.some((t) => t.total_cad) && (
        <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {totals
            .filter((t) => t.total_cad)
            .map((t) => (
              <StatTile
                key={`${t.record_type}-${t.office}`}
                label={`${typeLabel(t.record_type)} ${t.office ? OFFICE_LABEL[t.office] ?? "" : ""}`}
                value={money(t.total_cad)}
                note={`${t.summed_records} records · ${t.first_date} → ${t.last_date}`}
              />
            ))}
        </div>
      )}

      {records.length > 0 && (
        <div className="mt-6 overflow-x-auto">
          <table className="w-full min-w-[620px] border-y border-ink text-left text-sm">
            <thead className="border-b border-rule">
              <tr className="label-caps text-[10px] text-muted">
                <th className="py-2.5 pr-4 font-medium">Date</th>
                <th className="py-2.5 pr-4 font-medium">Type</th>
                <th className="py-2.5 pr-4 font-medium">Record</th>
                <th className="py-2.5 pr-4 text-right font-medium">Amount</th>
                <th className="py-2.5 text-right font-medium">Source</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {records.map((r, i) => {
                const note = noteOf.get(r.source_key);
                return (
                  <tr key={`${r.source_url}-${i}`} className="align-top transition-colors hover:bg-white/70">
                    <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums text-[11.5px] text-muted">
                      {recordDate(r)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-xs capitalize text-body">{typeLabel(r.record_type)}</td>
                    <td className="py-2.5 pr-4 text-ink">
                      {r.title}
                      {(r.counterparty || r.location) && (
                        <span className="mt-0.5 block text-xs text-muted">
                          {[r.counterparty, r.location].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums text-[13px] text-ink">
                      {money(r.amount_cad)}
                      {r.is_cumulative && <span className="block text-[10px] text-muted">cumulative</span>}
                    </td>
                    <td className="whitespace-nowrap py-2.5 text-right">
                      <a
                        href={r.source_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={r.source_publisher}
                        aria-label={`Source: ${r.source_publisher}`}
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-navy hover:underline"
                      >
                        {note ? `[${note}]` : r.source_publisher}
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {cat.records > records.length && (
            <p className="mt-3 text-xs text-muted">
              Showing the latest {records.length} of {cat.records.toLocaleString()}.{" "}
              <Link href="/chat" className="text-navy underline underline-offset-2">
                Ask MapleQuery
              </Link>{" "}
              for the rest.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
