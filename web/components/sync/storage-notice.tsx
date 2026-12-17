"use client";
/**
 * Warns before anything leaves this browser (lib/storage.ts never evicts
 * silently). Over the 50-item cap, or when the browser's storage is
 * full, it names the oldest notebooks or chats and offers to download
 * them before removing them. Nothing is removed until the person clicks
 * Remove, and Remove only appears after the download.
 */
import * as React from "react";
import { conversations, getIndex, loadEntry, notebooks, overCap, STORAGE_PRESSURE, type IndexEntry, type StoragePressureDetail } from "@/lib/storage";

type Collection = "notebooks" | "conversations";
type Pressure = { collection: Collection; reason: "over_cap" | "full"; entries: IndexEntry[] };

const NOUN: Record<Collection, [string, string]> = { notebooks: ["notebook", "notebooks"], conversations: ["chat", "chats"] };

function check(collection: Collection, reason: Pressure["reason"]): Pressure | null {
  // Over the cap: the ones past it. Full: the five oldest.
  const entries = reason === "over_cap" ? overCap(collection) : getIndex(collection).slice(-5).reverse();
  return entries.length ? { collection, reason, entries } : null;
}

function download(p: Pressure): void {
  const items = p.entries.map((e) => loadEntry<unknown>(p.collection, e.id)).filter(Boolean);
  const blob = new Blob([JSON.stringify({ kind: `maplequery-${p.collection}`, exportedAt: new Date().toISOString(), items }, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `maplequery-${p.collection}-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const BTN =
  "min-h-8 border border-ink bg-white px-2.5 font-mono text-[11px] uppercase tracking-[0.12em] text-ink hover:bg-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy [@media(pointer:coarse)]:min-h-11";

export function StorageNotice() {
  const [p, setP] = React.useState<Pressure | null>(null);
  const [saved, setSaved] = React.useState(false);

  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage exists only after mount
    setP(check("notebooks", "over_cap") ?? check("conversations", "over_cap"));
    const on = (e: Event) => {
      const d = (e as CustomEvent<StoragePressureDetail>).detail;
      setP(check(d.collection, d.reason));
      setSaved(false);
    };
    window.addEventListener(STORAGE_PRESSURE, on);
    return () => window.removeEventListener(STORAGE_PRESSURE, on);
  }, []);

  if (!p) return null;
  const [one, many] = NOUN[p.collection];
  const n = p.entries.length;
  const what = `${n} ${n === 1 ? one : many}`;
  const remove = () => {
    const store = p.collection === "notebooks" ? notebooks : conversations;
    for (const e of p.entries) store.remove(e.id);
    setP(null);
  };
  return (
    <div role="alert" className="border-b border-hairline bg-amber/10 px-4 py-2 md:px-6">
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink">
        <span className="min-w-0 flex-1">
          {p.reason === "full"
            ? `This browser's storage is full, so the last change wasn't saved here. Download the ${what} least recently used, then remove them to make room.`
            : `This browser keeps ${many} up to 50; it has ${n} more. Nothing is deleted without asking: download the oldest ${what}, then remove them.`}{" "}
          <span className="text-muted">({p.entries.map((e) => e.title).slice(0, 3).join(", ")}{n > 3 ? ", …" : ""})</span>
        </span>
        <button
          type="button"
          className={BTN}
          onClick={() => {
            download(p);
            setSaved(true);
          }}
        >
          Download {what}
        </button>
        {saved && (
          <button type="button" className={BTN} onClick={remove}>
            Remove them
          </button>
        )}
        <button type="button" className={`${BTN} border-rule`} onClick={() => setP(null)}>
          Later
        </button>
      </div>
    </div>
  );
}
