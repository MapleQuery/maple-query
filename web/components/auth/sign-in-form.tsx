"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { announceAuthChange, authClient } from "@/lib/auth-client";
import { cn } from "@/lib/utils";

type Step = { kind: "email" } | { kind: "code"; email: string; sentAt: number };

const RESEND_AFTER_S = 30;

const fieldClass =
  "h-11 w-full border border-ink/40 bg-white px-3 text-[16px] text-ink placeholder:text-muted focus-visible:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:opacity-60";
const primaryClass =
  "label-caps inline-flex h-11 w-full items-center justify-center gap-2 bg-coral px-5 text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-60";
const quietClass =
  "label-caps text-muted underline-offset-4 hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:pointer-events-none disabled:opacity-50";

/** Better Auth error → words. Never shows raw server text that could carry internals. */
function describe(err: { status?: number; code?: string; message?: string } | null | undefined, step: "send" | "verify") {
  const code = err?.code ?? "";
  if (err?.status === 429 || /TOO_MANY|RATE/i.test(code)) {
    return "Too many attempts. Wait a minute, then try again.";
  }
  if (step === "verify" && /INVALID_OTP|OTP_EXPIRED|INVALID|EXPIRED/i.test(code)) {
    return /EXPIRED/i.test(code)
      ? "That code has expired. Send a new one."
      : "That code isn't right. Check it, or send a new one.";
  }
  if (/INVALID_EMAIL/i.test(code)) return "That doesn't look like an email address.";
  return step === "send"
    ? "The code couldn't be sent just now. Try again in a moment."
    : "Sign-in didn't go through. Try again in a moment.";
}

export function SignInForm({ next, google }: { next: string; google: boolean }) {
  const router = useRouter();
  const [step, setStep] = React.useState<Step>({ kind: "email" });
  const [email, setEmail] = React.useState("");
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const codeRef = React.useRef<HTMLInputElement>(null);

  // Tick once a second while the resend button is waiting.
  React.useEffect(() => {
    if (step.kind !== "code") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [step.kind]);

  React.useEffect(() => {
    if (step.kind === "code") codeRef.current?.focus();
  }, [step.kind]);

  async function sendCode(to: string) {
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await authClient.emailOtp.sendVerificationOtp({ email: to, type: "sign-in" });
      if (err) {
        setError(describe(err, "send"));
        return;
      }
      setStep({ kind: "code", email: to, sentAt: Date.now() });
      setNow(Date.now());
      setCode("");
    } catch {
      setError(describe(null, "send"));
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    if (step.kind !== "code") return;
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await authClient.signIn.emailOtp({ email: step.email, otp: code.trim() });
      if (err) {
        setError(describe(err, "verify"));
        return;
      }
      announceAuthChange();
      router.replace(next);
      router.refresh();
    } catch {
      setError(describe(null, "verify"));
    } finally {
      setBusy(false);
    }
  }

  async function withGoogle() {
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await authClient.signIn.social({
        provider: "google",
        callbackURL: new URL(next, window.location.origin).toString(),
      });
      if (err) setError("Google sign-in isn't available right now. Use an email code instead.");
    } catch {
      setError("Google sign-in isn't available right now. Use an email code instead.");
    } finally {
      setBusy(false);
    }
  }

  const waitS =
    step.kind === "code" ? Math.max(0, RESEND_AFTER_S - Math.floor((now - step.sentAt) / 1000)) : 0;

  return (
    <div className="border border-rule bg-white/70 p-6 md:p-8">
      {step.kind === "email" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendCode(email.trim());
          }}
          className="space-y-4"
        >
          <label htmlFor="email" className="label-caps block text-muted">
            Email
          </label>
          <input
            id="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            placeholder="you@example.ca"
            className={fieldClass}
          />
          <button type="submit" disabled={busy || !email.trim()} className={primaryClass}>
            {busy ? "Sending…" : "Email me a code"}
            {!busy && <ArrowRight className="h-3.5 w-3.5" />}
          </button>
          <p className="text-[13px] leading-relaxed text-muted">
            We&apos;ll send a one-time code. No password. A new address makes a new account.
          </p>
        </form>
      ) : (
        <form onSubmit={verify} className="space-y-4">
          <p className="text-[15px] leading-relaxed text-body">
            We sent a code to <span className="font-medium text-ink">{step.email}</span>. It can take a
            minute to arrive; check spam if it doesn&apos;t.
          </p>
          <label htmlFor="code" className="label-caps block text-muted">
            Code
          </label>
          <input
            id="code"
            ref={codeRef}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={8}
            required
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            disabled={busy}
            className={cn(fieldClass, "font-mono text-lg tracking-[0.4em]")}
          />
          <button type="submit" disabled={busy || code.trim().length < 4} className={primaryClass}>
            {busy ? "Checking…" : "Sign in"}
          </button>
          <div className="flex items-center justify-between gap-4">
            <button
              type="button"
              className={quietClass}
              disabled={busy}
              onClick={() => {
                setStep({ kind: "email" });
                setError(null);
              }}
            >
              Different email
            </button>
            <button
              type="button"
              className={quietClass}
              disabled={busy || waitS > 0}
              onClick={() => void sendCode(step.email)}
            >
              {waitS > 0 ? `New code in ${waitS}s` : "Send a new code"}
            </button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-4 border-l-2 border-coral pl-3 text-[14px] leading-relaxed text-ink">
          {error}
        </p>
      )}

      {google && step.kind === "email" && (
        <>
          <div className="my-6 flex items-center gap-3" aria-hidden>
            <span className="h-px flex-1 bg-rule" />
            <span className="label-caps text-[10px] text-muted">or</span>
            <span className="h-px flex-1 bg-rule" />
          </div>
          <button
            type="button"
            onClick={() => void withGoogle()}
            disabled={busy}
            className="label-caps inline-flex h-11 w-full items-center justify-center border border-ink px-5 text-ink transition-colors hover:bg-ink hover:text-white disabled:opacity-60"
          >
            Continue with Google
          </button>
        </>
      )}
    </div>
  );
}
