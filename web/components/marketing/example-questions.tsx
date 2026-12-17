import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Reveal } from "./reveal";

interface ExampleQuestion {
  question: string;
  angle: string;
  tag: string;
}

/**
 * Six ways in. Each chip is a real question the corpus can answer, and
 * clicking through drops the visitor into a fresh chat with the composer
 * pre-filled — no blank canvas problem.
 */
const QUESTIONS: ExampleQuestion[] = [
  {
    question:
      "How much has the average household's purchasing power changed since 2015?",
    angle: "Cost of living",
    tag: "StatCan · live",
  },
  {
    question:
      "How has immigration changed Canada's population growth over the last 10 years?",
    angle: "Population",
    tag: "StatCan · live",
  },
  {
    question: "What percentage of Canadian exports go to the United States?",
    angle: "Trade",
    tag: "StatCan · live",
  },
  {
    question: "Which provinces are building the most housing per capita?",
    angle: "Housing",
    tag: "StatCan · per capita",
  },
  {
    question:
      "Which federal departments gave the most in grants and contributions last year?",
    angle: "Program spending",
    tag: "Spending · nightly copy",
  },
  {
    question: "Has Canada's GDP per capita actually grown over the last decade?",
    angle: "Economy",
    tag: "StatCan · live",
  },
];

export function ExampleQuestions() {
  return (
    <section className="border-t border-hairline">
      <div className="mx-auto max-w-6xl px-4 py-20 md:px-6 md:py-28">
        <Reveal>
          <span className="rule-red" />
          <p className="label-caps mt-4 text-muted">Try one on</p>
          <h2 className="mt-2 max-w-3xl font-serif text-3xl font-medium leading-tight tracking-[-0.01em] text-ink md:text-[2.5rem]">
            Real questions the corpus can answer.
          </h2>
          <p className="mt-3 max-w-xl text-body">
            Click any card. MapleQuery opens with the question pre-filled;
            you decide when to send.
          </p>
        </Reveal>

        <div className="mt-10 grid border-l border-t border-ink md:grid-cols-2 lg:grid-cols-3">
          {QUESTIONS.map((q, i) => (
            <Reveal key={q.question} delayMs={60 + i * 40} className="border-b border-r border-ink">
              <Link
                href={`/chat?q=${encodeURIComponent(q.question)}`}
                className="group flex h-full min-h-[190px] flex-col justify-between gap-6 bg-white/50 p-6 transition-colors hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy"
              >
                <div>
                  <div className="mb-4 flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
                    <span className="text-coral">
                      {String(i + 1).padStart(2, "0")} · {q.angle}
                    </span>
                    <span>{q.tag}</span>
                  </div>
                  <p className="font-serif text-[19px] leading-snug text-ink">
                    {q.question}
                  </p>
                </div>
                <span className="label-caps inline-flex items-center gap-1 text-[10px] text-ink group-hover:text-coral">
                  Open in chat
                  <ArrowUpRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                </span>
              </Link>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}
