import { LogoMark } from "@/components/ui/logo";
import { MapleLeaf } from "@/components/ui/maple-leaf";
import { DEMO_ANSWER as A, billions } from "@/lib/demo-answer";

/**
 * The hero's chat card: one real question and its answer, static. It
 * renders complete on the server, so no one (reduced motion, a
 * screenshot, a slow phone) ever sees an empty or half-typed box.
 */
export function MiniChat() {
  const max = A.rows[0].value;
  return (
    <figure className="relative mx-auto w-full max-w-md">
      <div className="paper-card relative flex flex-col gap-4 border-ink p-5 shadow-xl">
        <span aria-hidden="true" className="stamp absolute -right-1 -top-6 bg-white sm:-right-4">
          Checked
        </span>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <LogoMark className="h-6 w-6" />
            <span className="label-caps text-muted">Ask</span>
          </div>
          <span className="font-mono text-[10px] text-muted">Real answer</span>
        </div>

        <div className="flex justify-end">
          <p className="max-w-[88%] border border-hairline bg-surface-soft/80 px-3.5 py-2 text-[13px] leading-relaxed text-ink">
            {A.question}
          </p>
        </div>

        <div className="flex gap-2.5">
          <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center border border-hairline bg-white">
            <MapleLeaf size={16} />
          </span>
          <div className="min-w-0 flex-1 space-y-3">
            <p className="font-serif text-[14.5px] leading-relaxed text-ink">
              In {A.fiscalYear}, the latest complete fiscal year, Indigenous
              Services Canada committed the most: {billions(A.rows[0].value)},
              then Immigration, Refugees and Citizenship Canada at{" "}
              {billions(A.rows[1].value)}.
              <sup className="footnote-ref ml-0.5">[1]</sup>
            </p>

            <ol className="space-y-1.5" aria-label={`Top departments, ${A.fiscalYear}`}>
              {A.rows.map((r, i) => (
                <li key={r.name} className="grid grid-cols-[1fr_auto] items-center gap-x-2">
                  <span className="truncate text-[11.5px] text-body" title={r.name}>
                    {r.name}
                  </span>
                  <span className="tabular-nums text-[11px] tabular-nums text-ink">
                    {billions(r.value)}
                  </span>
                  <span
                    aria-hidden="true"
                    className={i === 0 ? "col-span-2 h-1.5 bg-coral" : "col-span-2 h-1.5 bg-chart-1"}
                    style={{ width: `${(r.value / max) * 100}%` }}
                  />
                </li>
              ))}
            </ol>

            <p className="border-t border-hairline pt-2.5 text-[11px] leading-snug text-muted">
              <span className="label-caps text-[9.5px] text-ink">Coverage</span>{" "}
              [1] {A.sourceTitle}, nightly copy updated {A.updated}. Committed
              agreement values, not amounts paid out.
            </p>
          </div>
        </div>
      </div>
    </figure>
  );
}
