import type {
  ComponentPropsWithoutRef,
  ReactElement,
  ReactNode,
  Ref,
} from "react";
import { cn } from "./cn";

/** Visual weight of an `IconButton`; defaults to `ghost`. */
export type IconButtonVariant = "ghost" | "secondary" | "danger";

/** Shared 44x44 hit area, one focus ring and the hover/active transition. */
const BASE =
  "inline-grid size-11 shrink-0 place-items-center rounded-lg border transition-colors " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface " +
  "disabled:cursor-not-allowed disabled:opacity-50";

const VARIANTS: Readonly<Record<IconButtonVariant, string>> = {
  ghost:
    "border-transparent text-secondary hover:bg-surface-sunken hover:text-primary active:brightness-95",
  secondary:
    "border-line-strong bg-surface-raised text-primary hover:bg-surface-sunken active:brightness-95",
  danger:
    "border-danger-line bg-transparent text-danger-fg hover:bg-danger-wash active:brightness-95",
};

export interface IconButtonProps
  extends Omit<
    ComponentPropsWithoutRef<"button">,
    "children" | "className" | "aria-label"
  > {
  /** Accessible name; required because an icon-only control has no text. */
  readonly label: string;
  /** Visual weight; defaults to `ghost`. */
  readonly variant?: IconButtonVariant;
  /** The glyph or icon rendered inside the 44x44 target. */
  readonly children: ReactNode;
  /** Extra classes appended to the variant's token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
  /** Forwarded ref; React 19 function components accept `ref` as a prop. */
  readonly ref?: Ref<HTMLButtonElement>;
}

/**
 * Square icon-only control.
 *
 * `label` becomes `aria-label`, so the control is never nameless; the hit area
 * is a fixed 44x44 (`size-11`) regardless of the glyph or variant. Used for
 * dialog close buttons and compact header actions.
 */
export function IconButton({
  label,
  variant = "ghost",
  children,
  className,
  testId,
  type = "button",
  ...buttonProps
}: IconButtonProps): ReactElement {
  return (
    <button
      {...buttonProps}
      type={type}
      aria-label={label}
      className={cn(BASE, VARIANTS[variant], className)}
      data-testid={testId}
    >
      <span
        aria-hidden="true"
        className="grid place-items-center text-base leading-none"
      >
        {children}
      </span>
    </button>
  );
}
