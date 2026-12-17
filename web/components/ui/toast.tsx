"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

type ToastKind = "info" | "success" | "error";

/** A button in the toast: "Undo" for anything destructive. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastMessage {
  id: string;
  kind: ToastKind;
  text: string;
  action?: ToastAction;
}

interface ToastContextValue {
  show: (text: string, kind?: ToastKind, action?: ToastAction) => void;
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

export function useToast(): ToastContextValue {
  const ctx = React.useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within <ToastProvider>");
  return ctx;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastMessage[]>([]);

  const dismiss = React.useCallback((id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);
  const show = React.useCallback(
    (text: string, kind: ToastKind = "info", action?: ToastAction) => {
      const id = Math.random().toString(36).slice(2);
      // An undo offer replaces what was showing: one thing to read, and
      // the button always undoes the newest change.
      setToasts((prev) => [...(action ? [] : prev), { id, kind, text, action }]);
      // Long enough to read and reach for the button.
      setTimeout(() => dismiss(id), action ? 8000 : 3200);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ show }}>
      {children}
      <div
        className="pointer-events-none fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2"
        role="status"
        aria-live="polite"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className={cn(
              "pointer-events-auto flex items-center gap-3 border-l-[3px] px-4 py-2.5 text-sm font-medium text-white shadow-lg animate-rise",
              t.kind === "info" && "border-coral bg-ink",
              t.kind === "success" && "border-white/40 bg-success",
              t.kind === "error" && "border-white/40 bg-error",
            )}
          >
            <span>{t.text}</span>
            {t.action && (
              <button
                type="button"
                onClick={() => {
                  t.action?.onClick();
                  dismiss(t.id);
                }}
                className="-my-1 min-h-8 border border-white/50 px-2.5 font-mono text-[11px] uppercase tracking-[0.12em] text-white hover:bg-white hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white [@media(pointer:coarse)]:min-h-11"
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
