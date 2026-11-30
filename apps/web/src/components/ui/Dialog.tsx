import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { IconButton } from "./IconButton";
import { cn } from "./cn";

/** Panel width of a `Dialog`; `sm` matches the profile dialog. */
export type DialogWidth = "sm" | "md" | "lg";

/** Panel padding; `none` lets a dialog lay itself out edge-to-edge. */
export type DialogPadding = "none" | "md";

/**
 * Tab-order candidates inside the panel. Anything focusable and not disabled
 * participates in the trap; the close button is always one of them.
 */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const WIDTHS: Readonly<Record<DialogWidth, string>> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
};

export interface DialogProps {
  /** Renders the dialog while true; unmounting releases focus and scroll. */
  readonly open: boolean;
  /** Called by Escape, a backdrop click and the close button. */
  readonly onClose: () => void;
  /** Dialog heading; also the accessible name via `aria-labelledby`. */
  readonly title: ReactNode;
  readonly children: ReactNode;
  /** Accessible name for the close control (it is icon-only). */
  readonly closeLabel: string;
  /** Optional action row under the content, e.g. two `Button`s. */
  readonly footer?: ReactNode;
  /** Panel width; defaults to `sm`. */
  readonly width?: DialogWidth;
  /** Panel padding; defaults to `md`. */
  readonly padding?: DialogPadding;
  /** Overrides the element focused on open (defaults to the close button). */
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Element that receives focus on close. Defaults to whatever had focus when
   * the dialog opened, which is the trigger in a pointer- or keyboard-driven
   * flow; pass the trigger's ref when the opener is known.
   */
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  /** Extra classes appended to the panel's token classes. */
  readonly className?: string;
  /** Sets `data-testid` on the backdrop wrapper. */
  readonly testId?: string;
  /** Sets `data-testid` on the close button. */
  readonly closeTestId?: string;
}

/**
 * Modal shell with real modality, rendered inline (no portal) so it stays a
 * descendant of the trigger's tree.
 *
 * On open it locks body scroll, moves focus to the close button (or
 * `initialFocusRef`), traps Tab inside the panel and closes on Escape or a
 * backdrop click; on close it restores the element that had focus and the
 * previous body overflow. The panel carries safe-area padding for the outer
 * top/bottom inset and a 44px close `IconButton`. The profile dialog can move
 * onto it unchanged: the backdrop is the outer element, the panel is its only
 * `role="dialog"` child with `aria-modal="true"` and `aria-labelledby`.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  closeLabel,
  footer,
  width = "sm",
  padding = "md",
  initialFocusRef,
  returnFocusRef,
  className,
  testId,
  closeTestId,
}: DialogProps): ReactElement | null {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // Body scroll lock for as long as the dialog is open.
  useEffect(() => {
    if (!open) {
      return;
    }
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
    };
  }, [open]);

  // Move focus in on open, and give it back to the opener on close.
  useEffect(() => {
    if (!open) {
      return;
    }
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const target = initialFocusRef?.current ?? closeRef.current;
    target?.focus();
    return () => {
      const restoreTo = returnFocusRef?.current ?? previouslyFocused;
      if (
        restoreTo !== null &&
        restoreTo !== undefined &&
        restoreTo.isConnected
      ) {
        restoreTo.focus();
      }
    };
  }, [open, initialFocusRef, returnFocusRef]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const panel = panelRef.current;
      if (panel === null) {
        return;
      }
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE),
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) {
        // Nothing focusable: keep focus on the panel itself.
        event.preventDefault();
        panel.focus();
        return;
      }
      const active = document.activeElement;
      const inside = active !== null && panel.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    },
    [onClose],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onKeyDown]);

  if (!open) {
    return null;
  }

  const onBackdropClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    // Only the backdrop itself closes: a click inside the panel bubbles here
    // with a different target and must be ignored.
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-start justify-center overflow-y-auto overscroll-contain bg-surface-overlay px-4",
        "pt-[calc(2.5rem_+_env(safe-area-inset-top))] pb-[calc(2.5rem_+_env(safe-area-inset-bottom))]",
      )}
      onClick={onBackdropClick}
      data-testid={testId}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          "w-full rounded-2xl border border-line bg-surface-panel shadow-xl outline-none",
          WIDTHS[width],
          padding === "md" ? "p-5" : "",
          className,
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="text-lg font-semibold text-primary">
            {title}
          </h2>
          <IconButton
            ref={closeRef}
            label={closeLabel}
            testId={closeTestId}
            onClick={onClose}
            className="-mt-1 -mr-1"
          >
            ✕
          </IconButton>
        </div>
        <div className="mt-4">{children}</div>
        {footer !== undefined ? (
          <div className="mt-4 flex flex-wrap gap-2">{footer}</div>
        ) : null}
      </div>
    </div>
  );
}
