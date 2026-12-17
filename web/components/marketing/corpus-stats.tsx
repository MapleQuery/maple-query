/**
 * What MapleQuery reads, in four figures. Static on purpose: each one
 * comes from the code and docs, not a live count.
 *  - 2.9M: rows in the four facts.* tables (grants 1,383,383; contracts
 *    1,336,159; travel 158,843; hospitality 68,951), docs/services/facts-load.md.
 *  - 14: the PM and 13 premiers, docs/design/politician-profiles.md.
 *  - ~8,000: StatCan WDS tables, ARCHITECTURE.md.
 *  - 0: the answer check strips any link off the government allowlist
 *    (core/agent/answer_check.py).
 */
const STATS = [
  {
    headline: "2.9M",
    label: "Federal spending records",
    sublabel: "grants, contracts, travel and hospitality, copied nightly from open.canada.ca",
  },
  {
    headline: "~8,000",
    label: "StatCan tables",
    sublabel: "read live from Statistics Canada",
  },
  {
    headline: "14",
    label: "Leader profiles",
    sublabel: "the Prime Minister and 13 premiers, refreshed weekly",
  },
  {
    headline: "0",
    label: "Non-government links",
    sublabel: "the answer check strips any that slip in",
  },
] as const;

export function CorpusStats() {
  return (
    <section aria-label="What MapleQuery reads" className="border-y border-ink bg-white/60">
      <dl className="mx-auto grid max-w-6xl grid-cols-2 md:grid-cols-4">
        {STATS.map((s, i) => (
          <div
            key={s.label}
            className="flex flex-col border-hairline px-4 py-7 even:border-l md:border-l md:px-6 md:first:border-l-0 [&:nth-child(n+3)]:border-t md:[&:nth-child(n+3)]:border-t-0"
          >
            <span className="font-mono text-[11px] text-muted">
              {String(i + 1).padStart(2, "0")}
            </span>
            <dt className="label-caps order-3 mt-3 text-ink">{s.label}</dt>
            <dd className="order-2 mt-3 font-serif text-[2.1rem] font-medium leading-none tracking-[-0.01em] text-ink tabular-nums md:text-[2.6rem]">
              {s.headline}
            </dd>
            <p className="order-4 mt-1 text-xs text-muted">{s.sublabel}</p>
          </div>
        ))}
      </dl>
    </section>
  );
}
