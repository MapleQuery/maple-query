"use client";

import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { DatasetCandidateT } from "@/lib/types";

export interface DatasetCardProps {
  index: number;
  candidate: DatasetCandidateT;
  isActive?: boolean;
  onHighlight?: () => void;
}

export function DatasetCard({
  index,
  candidate,
  isActive,
  onHighlight,
}: DatasetCardProps) {
  // Prefer the real title. Don't slice the summary into a pseudo-title —
  // it truncated mid-word ("…across multiple o") and duplicated the
  // summary shown just below. The summary still renders as its own line.
  const title = candidate.title?.trim() || "Untitled dataset";

  return (
    <li
      id={`ds-${candidate.package_id}`}
      onMouseEnter={onHighlight}
      className={cn(
        "scroll-mt-20 border border-hairline bg-white transition-colors duration-200 hover:border-ink",
        isActive && "src-flash",
      )}
    >
      <Link
        href={`https://open.canada.ca/data/en/dataset/${candidate.package_id}`}
        target="_blank"
        rel="noopener noreferrer"
        className="group block p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy"
      >
        <div className="mb-2 flex items-start justify-between gap-2">
          <span className="font-mono text-[11px] text-coral">[{index}]</span>
          {typeof candidate.distance === "number" && (
            <span className="font-mono text-[10px] text-muted">
              d={candidate.distance.toFixed(3)}
            </span>
          )}
        </div>
        <h3 className="font-serif text-[15px] font-medium leading-snug text-ink group-hover:underline group-hover:decoration-coral">
          {title}
        </h3>
        {candidate.summary && (
          <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-body">
            {candidate.summary}
          </p>
        )}
        <div className="mt-3 flex items-center justify-between">
          <span className="font-mono text-[11px] text-muted">
            {candidate.package_id}
          </span>
          <span className="label-caps inline-flex items-center gap-1 text-[10px] text-ink group-hover:text-coral">
            Open
            <ArrowUpRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
          </span>
        </div>
      </Link>
    </li>
  );
}
