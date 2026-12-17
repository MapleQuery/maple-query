import { CheckCheck, FileText, Landmark, ShieldCheck } from "lucide-react";
import { DEMO_ANSWER as A } from "@/lib/demo-answer";

interface Card {
  kind: string;
  icon: React.ReactNode;
  title: string;
  body: string;
  accent: string;
}

/** The rail for the hero's real answer, every card shown. Static by design. */
const CARDS: Card[] = [
  {
    kind: "Guard",
    icon: <ShieldCheck className="h-3.5 w-3.5" />,
    title: "A question about government data",
    body: "Researched. Only questions about MapleQuery itself are refused.",
    accent: "bg-success/15 text-success",
  },
  {
    kind: "Federal spending",
    icon: <Landmark className="h-3.5 w-3.5" />,
    title: A.sourceTitle,
    body: `Nightly copy, updated ${A.updated} · by fiscal year, then by department`,
    accent: "bg-navy/10 text-navy",
  },
  {
    kind: "Source",
    icon: <FileText className="h-3.5 w-3.5" />,
    title: "open.canada.ca record for each figure",
    body: "Three agreements spot-checked against the live DataStore",
    accent: "bg-teal/15 text-teal",
  },
  {
    kind: "Answer check",
    icon: <CheckCheck className="h-3.5 w-3.5" />,
    title: "Every number found in the sources",
    body: "Non-government links stripped · coverage line added",
    accent: "bg-red-tint text-coral-active",
  },
];

export function EvidenceDemo() {
  return (
    <div className="relative overflow-hidden border border-ink bg-surface-soft/70 p-4 shadow-lg">
      <div className="mb-3 flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
          Evidence rail
        </span>
        <span className="font-mono text-[10px] text-muted">4 steps</span>
      </div>
      <ol className="space-y-2.5">
        {CARDS.map((c, i) => (
          <li key={c.kind} className="border border-hairline bg-white p-3">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] text-coral">
                {String(i + 1).padStart(2, "0")}
              </span>
              <span
                className={
                  "inline-flex items-center gap-1 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.14em] " +
                  c.accent
                }
              >
                {c.icon}
                {c.kind}
              </span>
            </div>
            <p className="mt-1.5 text-[12.5px] font-medium text-ink">{c.title}</p>
            <p className="mt-0.5 tabular-nums text-[10.5px] text-muted">{c.body}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
