"use client";

import * as React from "react";
import { getCorpusStats, type CorpusStats as CorpusStatsT } from "@/lib/api";

export function CorpusStats() {
  const [stats, setStats] = React.useState<CorpusStatsT | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    const controller = new AbortController();
    getCorpusStats(controller.signal)
      .then((s) => setStats(s))
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        setFailed(true);
      });
    return () => controller.abort();
  }, []);

  const datasets = pick(stats?.datasets, failed, "3,700+");
  const documents = pick(stats?.documents, failed, "14,000+");
  const rows = pick(stats?.rows, failed, "Millions");

  // While the API wakes from zero, the approximate counts stand in,
  // dimmed, rather than a placeholder that reads as "zero datasets".
  return (
    <section aria-label="What MapleQuery reads" className="border-y border-ink bg-white/60">
      <dl className="mx-auto grid max-w-6xl grid-cols-2 md:grid-cols-4">
        <Callout
          n="01"
          headline={datasets ?? "3,700+"}
          label="Datasets"
          sublabel="packages from open.canada.ca"
          loading={datasets === null}
        />
        <Callout
          n="02"
          headline={documents ?? "14,000+"}
          label="Documents"
          sublabel="CSV files within them"
          loading={documents === null}
        />
        <Callout
          n="03"
          headline={rows ?? "Millions"}
          label="Rows"
          sublabel="queryable with SQL"
          loading={rows === null}
        />
        <Callout
          n="04"
          headline="8,000+"
          label="StatCan tables"
          sublabel="read live, current to the day"
        />
      </dl>
    </section>
  );
}

function pick(
  live: number | undefined,
  failed: boolean,
  fallback: string,
): string | null {
  if (typeof live === "number") return formatInt(live);
  if (failed) return fallback;
  return null;
}

function Callout({
  n,
  headline,
  label,
  sublabel,
  loading = false,
}: {
  n: string;
  headline: string;
  label: string;
  sublabel: string;
  loading?: boolean;
}) {
  return (
    <div className="flex flex-col border-hairline px-4 py-7 even:border-l md:border-l md:px-6 md:first:border-l-0 [&:nth-child(n+3)]:border-t md:[&:nth-child(n+3)]:border-t-0">
      <span className="font-mono text-[11px] text-muted">{n}</span>
      <dt className="label-caps order-3 mt-3 text-ink">{label}</dt>
      <dd
        className={
          "order-2 mt-3 font-serif text-[2.1rem] font-medium leading-none tracking-[-0.01em] text-ink tabular-nums md:text-[2.6rem] " +
          (loading ? "animate-pulse text-ink/30" : "")
        }
      >
        {headline}
      </dd>
      <p className="order-4 mt-1 text-xs text-muted">{sublabel}</p>
    </div>
  );
}

function formatInt(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return Math.round(n).toLocaleString("en-US");
}
