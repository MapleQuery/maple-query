"use client";

import type * as React from "react";
import Link from "next/link";
import { Plus, Trash2 } from "lucide-react";
import { conversations } from "@/lib/storage";
import { cn } from "@/lib/utils";

export interface ConversationSwitcherProps {
  currentId?: string;
  onNew: () => void;
  onDelete: (id: string) => void;
  index: { id: string; title: string; updatedAt: string }[];
  /** Signed in: the account's chats that aren't on this device yet. */
  accountOnly?: { id: string; title: string; updatedAt: string }[];
  /** Under the list (the account's Trash). */
  footer?: React.ReactNode;
}

export function ConversationSwitcher({
  currentId,
  onNew,
  onDelete,
  index,
  accountOnly = [],
  footer,
}: ConversationSwitcherProps) {
  return (
    <aside className="hidden w-64 shrink-0 border-r border-rule bg-surface-soft/50 lg:flex lg:flex-col">
      <div className="border-b border-hairline p-3">
        <button
          type="button"
          onClick={onNew}
          className="label-caps flex h-10 w-full items-center justify-center gap-2 border border-ink bg-white text-ink transition-colors hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
        >
          <Plus className="h-4 w-4" /> New conversation
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-2">
        <p className="label-caps mb-2 px-2 pt-1 text-[10px] text-muted">
          Recent
        </p>
        {index.length + accountOnly.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted">
            No conversations yet. Ask something to get started.
          </p>
        ) : (
          <ul className="space-y-px">
            {index.map((c) => (
              <li key={c.id}>
                <div
                  className={cn(
                    "group flex items-center gap-2 border-l-2 px-2 py-2 transition-colors",
                    currentId === c.id
                      ? "border-coral bg-white"
                      : "border-transparent hover:bg-white/60",
                  )}
                >
                  <Link
                    href={`/chat/${c.id}`}
                    className="flex min-w-0 flex-1 flex-col text-left"
                  >
                    <span
                      className={cn(
                        "line-clamp-1 text-sm",
                        currentId === c.id
                          ? "font-medium text-ink"
                          : "text-body",
                      )}
                    >
                      {c.title || "Untitled"}
                    </span>
                    <span className="font-mono text-[10px] text-muted">
                      {new Date(c.updatedAt).toLocaleDateString()}
                    </span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => onDelete(c.id)}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded p-1 text-muted transition-colors hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy"
                    aria-label="Delete conversation"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </li>
            ))}
            {accountOnly.map((c) => (
              <li key={c.id}>
                <Link href={`/chat/${c.id}`} className="flex min-w-0 flex-col border-l-2 border-transparent px-2 py-2 hover:bg-white/60">
                  <span className="line-clamp-1 text-sm text-body">{c.title || "Untitled"}</span>
                  <span className="font-mono text-[10px] text-muted">
                    {new Date(c.updatedAt).toLocaleDateString()} · in your account
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {footer}
      </div>
    </aside>
  );
}
