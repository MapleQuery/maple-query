import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex max-w-3xl flex-col items-center px-4 py-24 text-center md:py-32">
      <span className="stamp">No record found</span>
      <p className="mt-8 font-mono text-sm text-muted">404</p>
      <h1 className="mt-2 font-serif text-4xl font-light tracking-[-0.015em] text-ink md:text-5xl">
        This page isn&apos;t on file.
      </h1>
      <p className="mt-4 max-w-md leading-relaxed text-body">
        The address may have changed, or the record was never published. Ask the
        question directly, or look up a leader.
      </p>
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Link
          href="/chat"
          className="label-caps inline-flex h-11 items-center bg-coral px-5 text-white hover:bg-coral-active"
        >
          Ask a question
        </Link>
        <Link
          href="/politicians"
          className="label-caps inline-flex h-11 items-center border border-ink px-5 text-ink hover:bg-ink hover:text-white"
        >
          See the leaders
        </Link>
      </div>
    </main>
  );
}
