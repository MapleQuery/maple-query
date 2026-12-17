import { cn } from "@/lib/utils";

/** The eleven-point leaf, as one path (public-domain flag geometry). */
export const LEAF_PATH =
  "m-90 2030 45-863a95 95 0 0 0-111-98l-859 151 116-320a65 65 0 0 0-20-73l-941-762 212-99a65 65 0 0 0 34-79l-186-572 542 115a65 65 0 0 0 73-38l105-247 423 454a65 65 0 0 0 111-57l-204-1052 327 189a65 65 0 0 0 91-27l332-652 332 652a65 65 0 0 0 91 27l327-189-204 1052a65 65 0 0 0 111 57l423-454 105 247a65 65 0 0 0 73 38l542-115-186 572a65 65 0 0 0 34 79l212 99-941 762a65 65 0 0 0-20 73l116 320-859-151a95 95 0 0 0-111 98l45 863z";
export const LEAF_VIEWBOX = "-2015 -2000 4030 4030";

/** A bare leaf in `currentColor`. */
export function Leaf({ className }: { className?: string }) {
  return (
    <svg
      viewBox={LEAF_VIEWBOX}
      aria-hidden="true"
      className={cn("h-4 w-4", className)}
      fill="currentColor"
    >
      <path d={LEAF_PATH} />
    </svg>
  );
}

/**
 * The mark: a red leaf inside an ink-ruled square, like a registry seal
 * printed in the corner of a form.
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid h-8 w-8 place-items-center border border-ink bg-white text-coral",
        className,
      )}
    >
      <Leaf className="h-[18px] w-[18px]" />
    </span>
  );
}

/** Mark + wordmark, set in the serif. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-2.5", className)}>
      <LogoMark />
      <span className="font-serif text-[19px] font-semibold leading-none tracking-[-0.01em] text-ink">
        MapleQuery
      </span>
    </span>
  );
}
