import type { ReactElement, ReactNode } from "react";
import { cn } from "./cn";

/**
 * Surface treatment of a `Card`: `raised` and `flat` are static panels,
 * `interactive` adds hover feedback, `dialog` is the modal panel surface.
 */
export type CardVariant = "raised" | "flat" | "interactive" | "dialog";

/** Inner spacing of a `Card`; `none` lets the caller lay out edge-to-edge. */
export type CardPadding = "none" | "sm" | "md" | "lg";

const BASE = "rounded-2xl border";

const VARIANTS: Readonly<Record<CardVariant, string>> = {
  raised: "border-line bg-surface-panel",
  flat: "border-line-faint bg-surface-soft",
  interactive:
    "border-line bg-surface-panel transition-colors hover:border-line-strong hover:bg-surface-sunken",
  dialog: "border-line bg-surface-panel shadow-xl",
};

const PADDING: Readonly<Record<CardPadding, string>> = {
  none: "",
  sm: "p-3",
  md: "p-4",
  lg: "p-6",
};

export interface CardProps {
  /** Surface treatment; defaults to `raised`. */
  readonly variant?: CardVariant;
  /** Inner spacing; defaults to `md`. */
  readonly padding?: CardPadding;
  /** Extra classes appended to the variant's token classes. */
  readonly className?: string;
  readonly children: ReactNode;
  /**
   * Turns the card into a native `<button>` so an interactive card stays
   * keyboard reachable; without it the card is a plain `<div>` container.
   */
  readonly onClick?: () => void;
  /** Disables the native button form of an interactive card. */
  readonly disabled?: boolean;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
  /** Accessible name for the button form of an interactive card. */
  readonly "aria-label"?: string;
}

/**
 * Bordered surface used for panels, list rows, dialogs and settings blocks.
 *
 * `interactive` only changes the visuals; pass `onClick` so the element is a
 * real button (keyboard and pointer behave natively) instead of a styled div.
 */
export function Card({
  variant = "raised",
  padding = "md",
  className,
  children,
  onClick,
  disabled = false,
  testId,
  "aria-label": ariaLabel,
}: CardProps): ReactElement {
  const classes = cn(BASE, VARIANTS[variant], PADDING[padding], className);

  if (onClick !== undefined) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={ariaLabel}
        className={cn(classes, "w-full text-left")}
        data-testid={testId}
      >
        {children}
      </button>
    );
  }

  return (
    <div className={classes} data-testid={testId}>
      {children}
    </div>
  );
}
