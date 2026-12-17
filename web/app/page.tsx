import Link from "next/link";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { CorpusStats } from "@/components/marketing/corpus-stats";
import { EvidenceDemo } from "@/components/marketing/evidence-demo";
import { ExampleQuestions } from "@/components/marketing/example-questions";
import { MiniChat } from "@/components/marketing/mini-chat";
import { NotebookDemo } from "@/components/marketing/notebook-demo";
import { Reveal } from "@/components/marketing/reveal";

export default function LandingPage() {
  return (
    <>
      <Hero />
      <CorpusStats />
      <HowItWorks />
      <FeatureShowcase />
      <SourcesBand />
      <ExampleQuestions />
    </>
  );
}

function Hero() {
  return (
    <section className="relative overflow-hidden">
      <div className="mx-auto max-w-6xl px-4 pt-10 md:px-6 md:pt-14">
        <div className="rule-double flex items-center justify-between gap-4">
          <span className="label-caps text-[10px] text-muted">
            The public record, answered
          </span>
          <span className="label-caps hidden text-[10px] text-muted sm:inline">
            Federal · provincial · Statistics Canada
          </span>
        </div>
      </div>

      <div className="relative mx-auto grid max-w-6xl items-center gap-14 px-4 pb-20 pt-12 md:px-6 md:pb-24 md:pt-16 lg:grid-cols-[1.15fr_0.85fr]">
        <div>
          <h1 className="max-w-3xl font-serif text-[2.6rem] font-medium leading-[1.04] tracking-[-0.02em] text-ink sm:text-6xl md:text-[4.1rem]">
            Ask hard questions of government data. Get answers you can{" "}
            <em className="font-normal italic text-coral">cite</em>.
          </h1>
          <p className="mt-7 max-w-xl text-[17px] leading-relaxed text-body">
            MapleQuery researches your question in government sources only:
            Statistics Canada, open.canada.ca, Parliament, official
            government sites, and a nightly copy of federal spending
            records. Before you see the answer, every number is checked
            against those sources, and the reply ends by saying what it
            covers.
          </p>
          <div className="mt-9 flex flex-wrap items-center gap-3">
            <Link
              href="/chat"
              className="label-caps inline-flex h-11 items-center gap-2 bg-coral px-5 text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              Ask a question
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              href="/datasets"
              className="label-caps inline-flex h-11 items-center border border-ink px-5 text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              Browse the corpus
            </Link>
          </div>
        </div>

        <div className="relative lg:pl-4">
          <MiniChat />
        </div>
      </div>
    </section>
  );
}

const STEPS = [
  {
    n: "01",
    title: "Screen the question",
    body: "A guard turns away questions about MapleQuery itself. Every other question is researched and answered; that is the only refusal.",
    band: "ledger",
  },
  {
    n: "02",
    title: "Research government sources",
    body: "It reads StatCan tables and open.canada.ca live, searches and fetches government pages and documents, and queries the nightly copy of federal spending and the 14 leader profiles.",
    band: "dot-field",
  },
  {
    n: "03",
    title: "Check the answer",
    body: "Before it is sent, links off government domains are stripped and every number is matched against what the sources returned. A figure that can't be found is cut.",
    band: "hatch",
  },
  {
    n: "04",
    title: "Answer, with its coverage",
    body: "Plain language, each figure linked to its source, and a closing line on what the sources covered: the period, the as-of date, and any gaps.",
    band: "red",
  },
] as const;

function HowItWorks() {
  return (
    <section className="border-t border-hairline">
      <div className="mx-auto max-w-6xl px-4 py-20 md:px-6 md:py-24">
        <Reveal className="max-w-2xl">
          <span className="rule-red" />
          <h2 className="mt-4 font-serif text-3xl font-medium tracking-[-0.01em] text-ink md:text-[2.5rem] md:leading-tight">
            How an answer is made
          </h2>
          <p className="mt-3 text-body">
            The same four steps, every question. Nothing is answered from
            memory.
          </p>
        </Reveal>
        <ol className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <Reveal as="li" key={s.n} delayMs={i * 70} className="h-full">
              <div className="flex h-full flex-col border border-ink bg-white">
                <StepBand kind={s.band} />
                <div className="flex flex-1 flex-col p-5">
                  <span className="font-mono text-sm text-muted">{s.n}</span>
                  <h3 className="mt-4 font-serif text-[22px] font-medium leading-snug text-ink">
                    {s.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-body">
                    {s.body}
                  </p>
                </div>
              </div>
            </Reveal>
          ))}
        </ol>
      </div>
    </section>
  );
}

/** A thin decorative band at the top of each step card. */
function StepBand({ kind }: { kind: (typeof STEPS)[number]["band"] }) {
  const base = "h-11 border-b border-ink";
  if (kind === "ledger")
    return <div aria-hidden="true" className={`${base} ledger bg-surface-soft [background-size:100%_8px]`} />;
  if (kind === "dot-field")
    return <div aria-hidden="true" className={`${base} dot-field bg-surface-soft [background-size:8px_8px]`} />;
  if (kind === "hatch")
    return (
      <div
        aria-hidden="true"
        className={`${base} bg-surface-soft`}
        style={{
          backgroundImage:
            "repeating-linear-gradient(-45deg, rgba(27,26,23,0.22) 0 1px, transparent 1px 7px)",
        }}
      />
    );
  return (
    <div
      aria-hidden="true"
      className={`${base} bg-coral`}
      style={{
        backgroundImage:
          "repeating-linear-gradient(90deg, rgba(255,252,245,0.35) 0 1px, transparent 1px 9px)",
      }}
    />
  );
}

function FeatureShowcase() {
  return (
    <div className="border-t border-hairline">
      <Feature
        folio="I"
        kicker="Chat"
        title="Ask in plain language. Watch the answer build itself."
        body="Each question is screened, researched across government sources, then checked before you read it. The evidence rail shows every source as it is read: the StatCan table, the spending query, the page fetched. Nothing is a black box."
        cta={{ href: "/chat", label: "Open the chat" }}
        visual={<EvidenceDemo />}
      />

      <Feature
        reverse
        folio="II"
        kicker="Notebook"
        title="Turn answers into a brief you can share."
        body="Send an answer to a notebook, write around it, and keep every figure tied to its source. Charts read from the results, and the whole thing exports to PDF or Word."
        cta={{ href: "/notebook", label: "Open the notebook" }}
        visual={<NotebookDemo />}
      />
    </div>
  );
}

function Feature({
  folio,
  kicker,
  title,
  body,
  cta,
  visual,
  reverse = false,
}: {
  folio: string;
  kicker: string;
  title: string;
  body: string;
  cta: { href: string; label: string };
  visual: React.ReactNode;
  reverse?: boolean;
}) {
  return (
    <section className="border-b border-hairline">
      <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 py-20 md:grid-cols-2 md:px-6 md:py-24">
        <Reveal className={reverse ? "md:order-2" : ""}>
          <p className="flex items-baseline gap-3">
            <span className="font-serif text-lg italic text-coral">{folio}.</span>
            <span className="label-caps text-muted">{kicker}</span>
          </p>
          <h2 className="mt-3 max-w-lg font-serif text-3xl font-medium leading-tight tracking-[-0.01em] text-ink md:text-[2.4rem]">
            {title}
          </h2>
          <p className="mt-4 max-w-lg leading-relaxed text-body">{body}</p>
          <Link
            href={cta.href}
            className="label-caps mt-7 inline-flex items-center gap-1.5 border-b border-ink pb-1 text-ink transition-colors hover:border-coral hover:text-coral"
          >
            {cta.label}
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </Reveal>

        <Reveal delayMs={120} className={reverse ? "md:order-1" : ""}>
          {visual}
        </Reveal>
      </div>
    </section>
  );
}

const PUBLISHERS = [
  "Statistics Canada",
  "open.canada.ca",
  "Federal proactive disclosure",
  "House of Commons and LEGISinfo",
  "Provincial and territorial governments",
  "Government websites and documents",
];

/** Ink band naming the publishers answers come from. Names, not logos. */
function SourcesBand() {
  return (
    <section className="bg-ink text-white">
      <div className="mx-auto max-w-6xl px-4 py-14 md:px-6">
        <div className="grid gap-10 md:grid-cols-[0.9fr_1.1fr] md:items-center">
          <div>
            <p className="label-caps text-[#D8CFBC]">Where answers come from</p>
            <p className="mt-3 max-w-md font-serif text-2xl leading-snug md:text-[1.75rem]">
              Government publishers only. When the record is thin,
              MapleQuery says so instead of guessing.
            </p>
          </div>
          <ul className="grid grid-cols-1 border-t border-white/20 sm:grid-cols-2">
            {PUBLISHERS.map((p) => (
              <li
                key={p}
                className="flex items-center gap-3 border-b border-white/20 py-3.5 font-mono text-[13px] tracking-wide text-[#F1EADB] sm:odd:pr-6"
              >
                <span aria-hidden="true" className="h-1.5 w-1.5 bg-coral" />
                {p}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
