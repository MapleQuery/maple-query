import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { authSettings, currentUser } from "@/lib/server/auth";
import { safeNext } from "@/lib/safe-next";
import { SignInForm } from "@/components/auth/sign-in-form";

export const metadata: Metadata = {
  title: "Sign in · MapleQuery",
  robots: { index: false },
};
export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const sp = await searchParams;
  const next = safeNext(Array.isArray(sp.next) ? sp.next[0] : sp.next);
  const settings = authSettings();

  if (settings && (await currentUser())) redirect(next);

  return (
    <main className="mx-auto max-w-md px-4 py-14 md:py-20">
      <div className="rule-double flex items-center justify-between gap-4">
        <span className="label-caps text-[10px] text-muted">Account · optional</span>
      </div>
      <h1 className="mt-8 font-serif text-[2.25rem] font-light leading-[1.08] tracking-[-0.015em] text-ink">
        Sign in
      </h1>

      {settings ? (
        <>
          <p className="mt-4 text-[16px] leading-relaxed text-body">
            You don&apos;t need an account: asking questions and keeping notebooks work without one.
            Signed in, your notebooks and chats sync to your account, so they&apos;re on every device
            you sign in on. See <Link href="/account#privacy" className="underline underline-offset-2">what&apos;s stored</Link>.
          </p>
          <div className="mt-8">
            <SignInForm next={next} google={settings.google} />
          </div>
        </>
      ) : (
        <>
          <p className="mt-4 text-[16px] leading-relaxed text-body">
            Sign-in isn&apos;t available on this deployment. Everything else works without it.
          </p>
          <Link
            href="/"
            className="label-caps mt-8 inline-flex h-11 items-center border border-ink px-5 text-ink hover:bg-ink hover:text-white"
          >
            Back to MapleQuery
          </Link>
        </>
      )}
    </main>
  );
}
