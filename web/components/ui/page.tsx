import * as React from "react";
import { AlertTriangle, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Masthead for a content page: a double rule with a small-caps eyebrow,
 * a serif title, and an optional lede and actions. Every browse page
 * (leaders, datasets, profiles) opens with one so they read as one
 * publication.
 */
export function PageHeader({
  eyebrow,
  aside,
  title,
  lede,
  actions,
  className,
  children,
}: {
  eyebrow: React.ReactNode;
  aside?: React.ReactNode;
  title: React.ReactNode;
  lede?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <header className={cn("mb-10", className)}>
      <div className="rule-double flex items-center justify-between gap-4">
        <span className="label-caps text-[10px] text-muted">{eyebrow}</span>
        {aside && (
          <span className="label-caps text-right text-[10px] text-muted">
            {aside}
          </span>
        )}
      </div>
      <div className="mt-8 flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
        <div className="min-w-0">
          <h1 className="max-w-4xl font-serif text-[2.25rem] font-light leading-[1.08] tracking-[-0.015em] text-ink md:text-5xl">
            {title}
          </h1>
          {lede && (
            <div className="mt-4 max-w-2xl text-[16px] leading-relaxed text-body">
              {lede}
            </div>
          )}
        </div>
        {actions && <div className="flex shrink-0 gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/** Section heading with a red folio number: "01  Travel and hospitality". */
export function SectionHeading({
  folio,
  title,
  meta,
  className,
  as: Tag = "h2",
}: {
  folio?: string;
  title: React.ReactNode;
  meta?: React.ReactNode;
  className?: string;
  as?: "h2" | "h3";
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-baseline gap-x-4 gap-y-2 border-b border-ink pb-3",
        className,
      )}
    >
      {folio && <span className="folio">{folio}</span>}
      <Tag className="font-serif text-[1.6rem] font-light leading-tight tracking-[-0.01em] text-ink">
        {title}
      </Tag>
      {meta && <div className="ml-auto flex items-center gap-3">{meta}</div>}
    </div>
  );
}

/** A framed figure: label, big number, footnote. Gauge-style stat tile. */
export function StatTile({
  label,
  value,
  note,
  className,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  note?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("border border-hairline bg-white px-4 py-3.5", className)}>
      <p className="label-caps text-[10px] text-muted">{label}</p>
      <p className="mt-2 font-serif text-[1.65rem] font-light leading-none tracking-[-0.01em] text-ink tabular-nums">
        {value}
      </p>
      {note && <p className="mt-2 tabular-nums text-[10.5px] text-muted">{note}</p>}
    </div>
  );
}

/** Error notice: a red-ruled slip, not a pink bubble. */
export function ErrorNotice({
  title = "Something went wrong",
  children,
  className,
}: {
  title?: string;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex gap-3 border border-error/40 border-l-[3px] border-l-error bg-white px-4 py-3 text-sm",
        className,
      )}
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-error" />
      <div className="min-w-0">
        <p className="font-medium text-ink">{title}</p>
        {children && <div className="mt-0.5 break-words text-body">{children}</div>}
      </div>
    </div>
  );
}

/** Empty state on ruled paper: an icon in a box, a serif line, a hint. */
export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "ledger flex flex-col items-center border border-dashed border-rule bg-white/50 px-6 py-14 text-center",
        className,
      )}
    >
      {Icon && (
        <span className="mb-4 grid h-10 w-10 place-items-center border border-ink bg-white text-ink">
          <Icon className="h-4 w-4" />
        </span>
      )}
      <p className="font-serif text-xl text-ink">{title}</p>
      {children && (
        <div className="mt-2 max-w-md text-sm leading-relaxed text-muted">
          {children}
        </div>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
