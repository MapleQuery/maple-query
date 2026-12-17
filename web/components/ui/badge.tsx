import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.1em]",
  {
    variants: {
      variant: {
        default: "border-hairline bg-white text-muted",
        navy: "border-transparent bg-navy/10 text-navy",
        coral: "border-transparent bg-red-tint text-red-deep",
        success: "border-transparent bg-success/15 text-success",
        amber: "border-transparent bg-amber/20 text-gold-text",
        error: "border-transparent bg-error/15 text-error",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant, className }))} {...props} />
  );
}
