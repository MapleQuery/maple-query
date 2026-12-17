/**
 * A shared notebook, read-only: the same document the PDF and Word
 * exports build (`buildReport`, lib/report.ts), rendered as HTML.
 *
 * Safe by construction for a page anyone with the link can open: text
 * goes through React (escaped); links are kept only when http(s); chart
 * SVG is shown as an image (`data:` URL), so nothing in it can run.
 */
import type { Report, ReportRun } from "@/lib/report";

function Runs({ runs }: { runs: ReportRun[] }) {
  return (
    <>
      {runs.map((r, i) => {
        const style = {
          ...(r.color && /^#[0-9a-f]{6}$/i.test(r.color) ? { color: r.color } : {}),
          ...(r.scale ? { fontSize: `${Math.min(Math.max(r.scale, 0.5), 3)}em` } : {}),
        };
        let el = <span style={style}>{r.text}</span>;
        if (r.mono) el = <code className="font-mono text-[0.92em]">{el}</code>;
        if (r.italic) el = <em>{el}</em>;
        if (r.bold) el = <strong>{el}</strong>;
        if (r.link && /^https?:\/\//i.test(r.link)) {
          el = (
            <a href={r.link} target="_blank" rel="noopener noreferrer nofollow" className="text-navy underline underline-offset-2">
              {el}
            </a>
          );
        }
        return <span key={i}>{el}</span>;
      })}
    </>
  );
}

export function SharedReport({ report }: { report: Report }) {
  return (
    <div className="space-y-4 text-[15px] leading-relaxed text-body">
      {report.nodes.map((n, i) => {
        switch (n.kind) {
          case "title":
            return (
              <h2 key={i} className="text-2xl font-light text-ink">
                {n.text}
              </h2>
            );
          case "heading": {
            const cls = n.level === 1 ? "text-2xl font-light" : n.level === 2 ? "text-xl font-normal" : "text-base font-medium";
            return (
              <h3 key={i} className={`${cls} pt-4 text-ink`}>
                <Runs runs={n.runs} />
              </h3>
            );
          }
          case "paragraph":
            return (
              <p key={i}>
                <Runs runs={n.runs} />
              </p>
            );
          case "list": {
            const items = n.items.map((it, j) => (
              <li key={j}>
                <Runs runs={it} />
              </li>
            ));
            return n.ordered ? (
              <ol key={i} start={n.start} className="list-decimal space-y-1 pl-6">
                {items}
              </ol>
            ) : (
              <ul key={i} className="list-disc space-y-1 pl-6">
                {items}
              </ul>
            );
          }
          case "code":
            return (
              <pre key={i} className="overflow-x-auto border border-hairline bg-surface-soft p-3 font-mono text-[12px] text-ink">
                {n.lines.join("\n")}
              </pre>
            );
          case "note":
            return (
              <p key={i} className="text-[13px] text-muted">
                {n.text}
              </p>
            );
          case "table":
            return (
              <figure key={i} className="overflow-x-auto">
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      {n.columns.map((c, j) => (
                        <th key={j} className="border-b border-ink px-2 py-1 text-left font-medium text-ink">
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {n.rows.map((row, j) => (
                      <tr key={j}>
                        {row.map((cell, k) => (
                          <td key={k} className="border-b border-hairline px-2 py-1">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {n.note && <figcaption className="mt-1 text-[12px] text-muted">{n.note}</figcaption>}
              </figure>
            );
          case "chart":
            return (
              <figure key={i}>
                <p className="font-medium text-ink">{n.title}</p>
                {n.subtitle && <p className="text-[13px] text-muted">{n.subtitle}</p>}
                {/* eslint-disable-next-line @next/next/no-img-element -- an inline data: SVG, not a remote image */}
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(n.svg)}`}
                  width={n.width}
                  height={n.height}
                  alt={n.title}
                  className="mt-2 h-auto max-w-full"
                />
                {n.caption.map((c, j) => (
                  <figcaption key={j} className="text-[12px] text-muted">
                    {c}
                  </figcaption>
                ))}
              </figure>
            );
        }
      })}
    </div>
  );
}
