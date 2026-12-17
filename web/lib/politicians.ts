import type { CoverageStatus } from "./types";

/** Short label + colour per coverage status. The words match the
 * agent's `politician_profile` status wording (STATUS_WORDING). */
export const STATUS_STYLE: Record<CoverageStatus, { label: string; className: string }> = {
  ingested: { label: "Published", className: "bg-success/15 text-success" },
  stale: { label: "Last good copy", className: "bg-amber/20 text-ink" },
  error: { label: "Unavailable", className: "bg-error/10 text-error" },
  pending: { label: "Not machine-readable yet", className: "bg-amber/20 text-ink" },
  not_published: { label: "Not published", className: "bg-surface-soft text-muted" },
  blocked: { label: "Site blocks access", className: "bg-error/10 text-error" },
};

export const CATEGORY_ORDER = [
  "executive_expenses",
  "member_expenses",
  "contracts",
  "legislative",
  "contributions",
  "ethics",
] as const;

export const CATEGORY_SHORT: Record<string, string> = {
  executive_expenses: "Expenses as leader",
  member_expenses: "Expenses as member",
  contracts: "Office contracts",
  legislative: "Votes & bills",
  contributions: "Contributions",
  ethics: "Ethics & gifts",
};

export const OFFICE_LABEL: Record<string, string> = {
  prime_minister: "as PM",
  premier: "as premier",
  minister: "as minister",
  member: "as member",
};

export function money(v: string | null | undefined): string {
  if (v == null || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return n.toLocaleString("en-CA", { style: "currency", currency: "CAD" });
}

export function recordDate(r: {
  event_date: string | null;
  period_start: string | null;
  period_end: string | null;
}): string {
  if (r.event_date) return r.event_date;
  if (r.period_start && r.period_end && r.period_start !== r.period_end)
    return `${r.period_start} → ${r.period_end}`;
  return r.period_end ?? r.period_start ?? "";
}

export function typeLabel(t: string): string {
  return t.replace(/_/g, " ");
}
