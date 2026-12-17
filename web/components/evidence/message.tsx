"use client";

import * as React from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { LogoMark } from "@/components/ui/logo";
import { MapleLoader } from "@/components/ui/maple-loader";
import { MarkdownLink } from "./markdown-link";
import { plainMath } from "@/lib/plain-math";

export interface MessageProps {
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  /** Live progress line shown beside the loader while no text has arrived. */
  progress?: string | null;
  meta?: React.ReactNode;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function Message({ role, content, streaming, progress, meta }: MessageProps) {
  if (role === "user") {
    return (
      <div className="mx-auto w-full max-w-3xl animate-rise">
        <p className="label-caps text-[10px] text-muted">Question</p>
        <p className="mt-1.5 border-l-2 border-ink pl-4 font-light text-[1.3rem] leading-snug tracking-[-0.01em] text-ink md:text-[1.45rem]">
          {content}
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl animate-rise">
      <div className="min-w-0">
        <div className="mb-3 flex items-center gap-2.5 border-b border-hairline pb-2">
          <LogoMark className="h-5 w-5 [&_svg]:h-3 [&_svg]:w-3" />
          <span className="label-caps text-[10px] text-ink">MapleQuery</span>
          <span className="label-caps text-[10px] text-muted">· Answer</span>
        </div>
        <div className="prose-body prose-answer max-w-none font-sans text-[16px] leading-[1.7] text-body">
          {content ? (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: MarkdownLink,
                code({ className, children, ...props }) {
                  const text = String(children ?? "");
                  const isBlock = className?.startsWith("language-");
                  if (!isBlock && UUID_RE.test(text.trim())) {
                    return (
                      <Link
                        href={`https://open.canada.ca/data/en/dataset/${text.trim()}`}
        target="_blank"
        rel="noopener noreferrer"
                        className="border border-hairline bg-white px-1 py-px font-mono text-[0.78em] text-navy hover:border-navy"
                      >
                        {text}
                      </Link>
                    );
                  }
                  return (
                    <code className={className} {...props}>
                      {children}
                    </code>
                  );
                },
              }}
            >
              {plainMath(content)}
            </ReactMarkdown>
          ) : streaming ? (
            <span className="inline-flex items-center gap-3 border border-hairline bg-white px-4 py-3 font-sans">
              <MapleLoader size={18} layout="row" />
              {progress && (
                <span className="border-l border-hairline pl-3 text-[13px] text-muted" aria-live="polite">
                  {progress}
                </span>
              )}
            </span>
          ) : (
            <span className="text-muted">…</span>
          )}
          {content && streaming && <StreamingCursor />}
        </div>
        {meta && <div className="mt-4 font-sans">{meta}</div>}
      </div>
    </div>
  );
}

function StreamingCursor() {
  return (
    <span
      aria-hidden="true"
      className="ml-0.5 inline-block h-4 w-[2px] animate-dot-blink bg-coral align-middle"
    />
  );
}
