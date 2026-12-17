"use client";
/**
 * The account's notebook Trash, under the notebook list: Restore, or
 * Delete forever. Items stay 30 days, then the daily purge deletes them.
 * Shown only when signed in.
 */
import * as React from "react";
import { RotateCcw, Trash2 } from "lucide-react";
import { useToast } from "@/components/ui/toast";
import { accountId } from "@/lib/account";
import { NOTEBOOKS_CHANGED, notebookSync } from "@/lib/notebook-sync-client";
import type { ServerSummary } from "@/lib/notebook-sync";

export function NotebookTrash({ onRestored }: { onRestored: (id: string) => void }) {
  const toast = useToast();
  const [signedIn, setSignedIn] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [items, setItems] = React.useState<ServerSummary[] | null>(null);

  const refresh = React.useCallback(async () => {
    setItems(await notebookSync().listServer(true));
  }, []);

  React.useEffect(() => {
    let live = true;
    void accountId().then((a) => live && setSignedIn(!!a));
    const on = () => {
      if (open) void refresh();
    };
    window.addEventListener(NOTEBOOKS_CHANGED, on);
    return () => {
      live = false;
      window.removeEventListener(NOTEBOOKS_CHANGED, on);
    };
  }, [open, refresh]);

  if (!signedIn) return null;

  return (
    <div className="mt-4 border-t border-hairline pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((o) => !o);
          if (!open) void refresh();
        }}
        className="label-caps flex w-full items-center gap-1.5 px-2 py-1 text-[10px] text-muted hover:text-ink"
      >
        <Trash2 className="h-3 w-3" /> Trash
      </button>
      {open && (
        <div className="px-2 pt-1">
          {items === null ? (
            <p className="py-2 text-xs text-muted">Couldn&apos;t load Trash.</p>
          ) : items.length === 0 ? (
            <p className="py-2 text-xs text-muted">Trash is empty. Deleted notebooks stay here 30 days.</p>
          ) : (
            <ul className="space-y-0.5">
              {items.map((it) => (
                <li key={it.id} className="group flex items-center gap-1 py-1">
                  <span className="line-clamp-1 min-w-0 flex-1 text-sm text-muted">{it.title}</span>
                  <button
                    type="button"
                    aria-label={`Restore ${it.title}`}
                    title="Restore"
                    className="p-1 text-muted hover:text-ink"
                    onClick={async () => {
                      if (await notebookSync().restore(it.id)) {
                        await refresh();
                        onRestored(it.id);
                      } else toast.show("Couldn't restore it. Try again in a moment.", "error");
                    }}
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${it.title} forever`}
                    title="Delete forever"
                    className="p-1 text-muted hover:text-error"
                    onClick={async () => {
                      if (!window.confirm(`Delete "${it.title}" forever? This can't be undone.`)) return;
                      if (await notebookSync().deleteForever(it.id)) await refresh();
                      else toast.show("Couldn't delete it. Try again in a moment.", "error");
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
