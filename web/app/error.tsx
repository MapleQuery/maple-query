"use client";

import Link from "next/link";

/** Route-level error boundary: says what happened and offers a retry. */
export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="mx-auto flex max-w-3xl flex-col items-center px-4 py-24 text-center md:py-32">
      <span className="stamp">Interrupted</span>
      <h1 className="mt-8 font-serif text-4xl font-medium tracking-[-0.015em] text-ink md:text-5xl">
        This page didn&apos;t load.
      </h1>
      <p className="mt-4 max-w-md leading-relaxed text-body">
        Something failed while drawing it. Government sources are sometimes
        slow overnight; trying again usually works.
      </p>
      {error.digest && (
        <p className="mt-3 font-mono text-[11px] text-muted">ref {error.digest}</p>
      )}
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <button
          type="button"
          onClick={reset}
          className="label-caps inline-flex h-11 items-center bg-coral px-5 text-white hover:bg-coral-active"
        >
          Try again
        </button>
        <Link
          href="/"
          className="label-caps inline-flex h-11 items-center border border-ink px-5 text-ink hover:bg-ink hover:text-white"
        >
          Home
        </Link>
      </div>
    </main>
  );
}
