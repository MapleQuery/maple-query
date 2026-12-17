import { DEMO_ANSWER as A, billions } from "@/lib/demo-answer";

/** A notebook page built from the hero's real answer. Static by design. */
export function NotebookDemo() {
  return (
    <div className="relative overflow-hidden border border-ink bg-white shadow-lg">
      <div className="flex items-center justify-between border-b border-hairline bg-surface-soft/60 px-4 py-2.5">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
          Notebook · draft
        </span>
        <span className="font-mono text-[10px] text-muted">Autosaved</span>
      </div>

      <div className="space-y-4 px-5 py-5">
        <h3 className="font-serif text-lg font-medium text-ink">
          Federal grants and contributions, {A.fiscalYear}
        </h3>
        <p className="text-[13px] leading-relaxed text-body">
          {`Five departments committed ${billions(
            A.rows.reduce((n, r) => n + r.value, 0),
          )} of the ${billions(A.total)} total.`}{" "}
          The table below is the answer&apos;s own result, kept with its
          source.
        </p>

        <div className="border border-hairline bg-surface-soft/50 p-3">
          <div className="flex items-center gap-2 text-[10px] text-muted">
            <span className="font-mono uppercase tracking-[0.14em]">Result</span>
            <span>Top 5 departments by committed value</span>
          </div>
          <div className="mt-2 overflow-hidden border border-hairline bg-white">
            <table className="w-full text-left text-[12px]">
              <thead className="border-b border-hairline bg-surface-soft/70 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-3 py-1.5 font-semibold">Department</th>
                  <th className="px-3 py-1.5 text-right font-semibold">{A.fiscalYear}</th>
                </tr>
              </thead>
              <tbody>
                {A.rows.map((r) => (
                  <tr key={r.name} className="border-b border-hairline/60 last:border-0">
                    <td className="max-w-0 truncate px-3 py-1.5 text-ink" title={r.name}>
                      {r.name}
                    </td>
                    <td className="w-20 px-3 py-1.5 text-right tabular-nums text-navy">
                      {billions(r.value)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <p className="text-[12px] leading-relaxed text-muted">
          Source: {A.sourceTitle}, nightly copy updated {A.updated}. Export to
          PDF or Word and every figure keeps its citation.
        </p>
      </div>
    </div>
  );
}
