import type { ReactElement, ReactNode } from "react";
import { cn } from "./cn";

/** Accent family of a `Badge`; defaults to `neutral`. */
export type BadgeTone = "neutral" | "accent" | "danger";

const BASE =
  "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide";

const TONES: Readonly<Record<BadgeTone, string>> = {
  neutral: "border-neutral-line text-neutral-fg",
  accent: "border-accent-line bg-accent-wash text-accent-fg",
  danger: "border-danger-line bg-danger-wash text-danger-fg",
};

export interface BadgeProps {
  /** Tone; defaults to `neutral`. */
  readonly tone?: BadgeTone;
  readonly children: ReactNode;
  /** Extra classes appended to the tone's token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
}

/**
 * Compact status pill: role badges, room state and counts.
 *
 * Rendered as a `<span>` so it can sit inside a heading, row or button.
 */
export function Badge({
  tone = "neutral",
  children,
  className,
  testId,
}: BadgeProps): ReactElement {
  return (
    <span className={cn(BASE, TONES[tone], className)} data-testid={testId}>
      {children}
    </span>
  );
}
