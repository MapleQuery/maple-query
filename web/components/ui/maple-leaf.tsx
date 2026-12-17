import { Leaf } from "./logo";
import { cn } from "@/lib/utils";

export interface MapleLeafProps {
  className?: string;
  /** Add the growing/shrinking pulse used by loaders. */
  pulse?: boolean;
  /** Rendered size in px (drives both width and height). */
  size?: number;
  /** Kept for API compatibility; the leaf is inline SVG and never lazy. */
  priority?: boolean;
}

/**
 * The flat red leaf. Inline SVG so it inherits colour, prints crisply,
 * and costs no request.
 */
export function MapleLeaf({ className, pulse = false, size = 32 }: MapleLeafProps) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={cn(
        "inline-grid select-none place-items-center text-coral",
        pulse && "origin-center animate-leaf-pulse",
        className,
      )}
    >
      <Leaf className="h-full w-full" />
    </span>
  );
}
