import type {
  ComponentPropsWithoutRef,
  ReactElement,
  ReactNode,
  Ref,
} from "react";
import { cn } from "./cn";

/** Visual weight of a `Button`; every variant reads from theme tokens only. */
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "danger"
  | "danger-quiet"
  | "ghost";

/** Control size; all sizes keep the 44px (min-h-11) tap target. */
export type ButtonSize = "xs" | "sm" | "md";

/**
 * Classes shared by every button flavour: 44px minimum tap target, a single
 * focus-visible ring, one hover/active transition and the disabled/busy look.
 */
const BASE =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border font-semibold transition-colors select-none " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface " +
  "disabled:cursor-not-allowed disabled:opacity-50 aria-busy:cursor-progress aria-busy:opacity-60";

const VARIANTS: Readonly<Record<ButtonVariant, string>> = {
  primary:
    "border-accent bg-accent text-on-accent hover:bg-accent-fg active:brightness-90",
  secondary:
    "border-line-strong bg-surface-raised text-primary hover:bg-surface-sunken active:brightness-95",
  danger:
    "border-danger bg-danger text-on-accent hover:bg-danger-fg active:brightness-90",
  "danger-quiet":
    "border-danger-line bg-transparent text-danger-fg hover:bg-danger-wash active:brightness-95",
  ghost:
    "border-transparent bg-transparent text-secondary hover:bg-surface-sunken hover:text-primary active:brightness-95",
};

const SIZES: Readonly<Record<ButtonSize, string>> = {
  xs: "px-2.5 text-xs",
  sm: "px-3 text-sm",
  md: "px-4 text-sm",
};

interface ButtonBaseProps {
  /** Visual weight; defaults to `primary`. */
  readonly variant?: ButtonVariant;
  /** Size; defaults to `sm`. */
  readonly size?: ButtonSize;
  /** Disables the control and shows a spinner beside the label. */
  readonly busy?: boolean;
  /** Extra classes appended to the variant's token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
  readonly children?: ReactNode;
}

/** Props for the `<button>` flavour of `Button`. */
type ButtonElementProps = Omit<
  ComponentPropsWithoutRef<"button">,
  keyof ButtonBaseProps | "children" | "ref"
> &
  ButtonBaseProps & {
    /** Forwarded ref; React 19 function components accept `ref` as a prop. */
    readonly ref?: Ref<HTMLButtonElement>;
  };

/** Props for the anchor flavour: `href` is what selects it. */
type ButtonAnchorProps = Omit<
  ComponentPropsWithoutRef<"a">,
  keyof ButtonBaseProps | "children" | "href" | "ref"
> &
  ButtonBaseProps & {
    /** Makes the control render as an `<a>` with identical styling. */
    readonly href: string;
    /** Forwarded ref for the anchor flavour. */
    readonly ref?: Ref<HTMLAnchorElement>;
  };

/** Props accepted by `Button`; a `href` renders an anchor, otherwise a button. */
export type ButtonProps =
  | (ButtonElementProps & { readonly href?: undefined })
  | ButtonAnchorProps;

/** Small spinner shown while `busy`; inherits the current text colour. */
function Spinner(): ReactElement {
  return (
    <span
      aria-hidden="true"
      className="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}

/**
 * The one action control of the shell.
 *
 * Variants: `primary` (accent fill), `secondary` (raised surface),
 * `danger` (danger fill), `danger-quiet` (outlined danger) and `ghost`
 * (borderless). Hover, active, focus-visible, disabled and busy states are
 * defined here once. With `href` it renders an anchor carrying the same
 * classes, so a link and a button look identical.
 */
export function Button(props: ButtonProps): ReactElement {
  const {
    variant = "primary",
    size = "sm",
    busy = false,
    className,
    children,
  } = props;
  const classes = cn(BASE, VARIANTS[variant], SIZES[size], className);

  if (props.href !== undefined) {
    const {
      href,
      variant: _variant,
      size: _size,
      busy: _busy,
      className: _className,
      testId,
      children: _children,
      ...anchorProps
    } = props;
    return (
      <a
        {...anchorProps}
        href={busy ? undefined : href}
        className={classes}
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        data-testid={testId}
      >
        {busy ? <Spinner /> : null}
        {children}
      </a>
    );
  }

  const {
    variant: _variant,
    size: _size,
    busy: _busy,
    className: _className,
    testId,
    children: _children,
    type = "button",
    ...buttonProps
  } = props;
  return (
    <button
      {...buttonProps}
      type={type}
      disabled={busy || buttonProps.disabled}
      className={classes}
      aria-busy={busy || undefined}
      data-testid={testId}
    >
      {busy ? <Spinner /> : null}
      {children}
    </button>
  );
}
