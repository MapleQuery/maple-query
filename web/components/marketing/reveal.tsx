import * as React from "react";

/**
 * A section wrapper that used to fade content in on scroll. Content now
 * renders visible from the first paint: hiding it until an observer
 * fired left empty boxes for reduced-motion users, screenshots, print
 * and anyone whose observer never ran. Kept so call sites stay simple.
 */
export function Reveal({
  children,
  className,
  as: Tag = "div",
}: {
  children: React.ReactNode;
  className?: string;
  /** Accepted for old call sites; there is no animation to delay. */
  delayMs?: number;
  as?: React.ElementType;
}) {
  return <Tag className={className}>{children}</Tag>;
}
