"use client";

import * as React from "react";
import { ArrowUp, Square } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ChatComposerProps {
  onSubmit: (text: string) => void;
  onAbort?: () => void;
  disabled?: boolean;
  streaming?: boolean;
  suggestions?: string[];
  placeholder?: string;
  /** Pre-fill the composer, e.g. from a `?q=` link on the landing page. */
  initialText?: string;
  /** Focus the input on mount — an empty chat has nothing else to do. */
  autoFocus?: boolean;
}

export function ChatComposer({
  onSubmit,
  onAbort,
  disabled,
  streaming,
  suggestions = [],
  placeholder = "Ask in plain language. MapleQuery will show its work.",
  initialText,
  autoFocus,
}: ChatComposerProps) {
  const [text, setText] = React.useState(initialText ?? "");
  const taRef = React.useRef<HTMLTextAreaElement>(null);

  const autosize = React.useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, []);

  React.useEffect(() => {
    autosize();
  }, [text, autosize]);

  React.useEffect(() => {
    if (autoFocus) taRef.current?.focus();
  }, [autoFocus]);

  const submit = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || disabled) return;
    onSubmit(trimmed);
    setText("");
  };

  return (
    <div className="border-t border-rule bg-canvas/95 px-4 py-4 backdrop-blur md:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-3xl">
      {suggestions.length > 0 && !streaming && (
        <div className="mb-3 flex flex-wrap gap-2">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => submit(s)}
              className="border border-hairline bg-white px-3 py-1.5 text-left text-[13px] text-body transition-colors hover:border-ink hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
            >
              {s}
            </button>
          ))}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(text);
        }}
        // The whole box reads as the input; a click on its padding
        // should not land nowhere.
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            taRef.current?.focus();
          }
        }}
        className={cn(
          "flex items-end gap-2 border border-ink bg-white p-2 shadow-md transition-colors focus-within:ring-2 focus-within:ring-navy focus-within:ring-offset-2 focus-within:ring-offset-canvas",
          disabled && "opacity-60",
        )}
      >
        <label htmlFor="composer-input" className="sr-only">
          Ask a question about Canadian government data
        </label>
        <textarea
          id="composer-input"
          ref={taRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit(text);
            }
          }}
          rows={1}
          disabled={disabled}
          placeholder={placeholder}
          className="max-h-56 flex-1 resize-none bg-transparent px-2 py-2 text-[15px] text-ink placeholder:text-muted focus:outline-none disabled:cursor-not-allowed"
        />
        {streaming ? (
          <button
            type="button"
            onClick={onAbort}
            className="grid h-10 w-10 place-items-center border border-ink bg-white text-ink transition-colors hover:bg-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
            aria-label="Stop"
          >
            <Square className="h-4 w-4" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={disabled || !text.trim()}
            className="grid h-10 w-10 place-items-center bg-coral text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-polar disabled:text-muted"
            aria-label="Send"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        )}
      </form>
      <p className="mt-2 hidden px-1 text-xs text-muted sm:block">
        MapleQuery answers from government sources only. Press{" "}
        <kbd className="border border-hairline bg-white px-1 font-mono text-[10px]">
          Enter
        </kbd>{" "}
        to send,{" "}
        <kbd className="border border-hairline bg-white px-1 font-mono text-[10px]">
          Shift + Enter
        </kbd>{" "}
        for a new line.
      </p>
      </div>
    </div>
  );
}
