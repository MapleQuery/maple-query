import { cn, formatDollars } from "@/lib/utils";

export interface CostBadgeProps {
  dollars: number;
  toolCalls?: number;
  elapsedMs?: number | null;
  cached?: boolean;
  className?: string;
}

export function CostBadge({
  dollars,
  toolCalls,
  elapsedMs,
  cached,
  className,
}: CostBadgeProps) {
  return (
    <div
      className={cn(
        "flex w-fit flex-wrap items-center gap-x-4 gap-y-1 border-y border-hairline py-1.5 text-[11px] text-muted",
        className,
      )}
    >
      <div className="flex items-center gap-1.5">
        <span className="font-mono uppercase tracking-wider">Cost</span>
        <span className="tabular-nums font-semibold text-ink">
          {formatDollars(dollars)}
        </span>
      </div>
      {toolCalls != null && (
        <div className="flex items-center gap-1.5">
          <span className="font-mono uppercase tracking-wider">Tools</span>
          <span className="tabular-nums font-semibold text-ink">{toolCalls}</span>
        </div>
      )}
      {elapsedMs != null && (
        <div className="flex items-center gap-1.5">
          <span className="font-mono uppercase tracking-wider">Elapsed</span>
          <span className="tabular-nums font-semibold text-ink">
            {elapsedMs < 1000
              ? `${elapsedMs} ms`
              : `${(elapsedMs / 1000).toFixed(1)} s`}
          </span>
        </div>
      )}
      {cached && (
        <span className="border border-teal/40 px-1.5 py-px font-mono text-[10px] text-teal">
          Cached
        </span>
      )}
    </div>
  );
}
