import {
  useId,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { cn } from "./cn";

const INPUT_BASE =
  "w-full min-h-11 rounded-lg border bg-surface-panel px-3 py-2 text-sm text-primary placeholder:text-placeholder " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-surface " +
  "disabled:cursor-not-allowed disabled:opacity-50";

export interface FormFieldProps
  extends Omit<
    ComponentPropsWithoutRef<"input">,
    "children" | "className" | "id" | "type"
  > {
  /** Visible label text; also the input's accessible name. */
  readonly label: string;
  /**
   * Renders the label for assistive technology only. Used where the design
   * hides the label but the field still needs an accessible name, e.g. the
   * create-room input.
   */
  readonly hideLabel?: boolean;
  /** Input type; restricted to the three form fields the app uses. */
  readonly type?: "text" | "email" | "password";
  /** Static guidance shown under the control when there is no error. */
  readonly hint?: string;
  /** Error text; sets `aria-invalid` and takes over the message slot. */
  readonly error?: string;
  /** Explicit `id` for the label/input pair; generated when omitted. */
  readonly id?: string;
  /** Sets `data-testid` on the input for e2e and unit tests. */
  readonly testId?: string;
  readonly trailing?: ReactNode;
  /** Extra classes for the wrapper element. */
  readonly className?: string;
}

/**
 * Labelled form control with hint and error slots.
 *
 * The label is visible by default; `hideLabel` keeps it as the accessible name
 * via `sr-only`. `hint` and `error` are wired through `aria-describedby`, the
 * error also sets `aria-invalid` and the danger border, and the wrapper is a
 * column so the caller can drop it into a form unchanged.
 */
export function FormField({
  label,
  hideLabel = false,
  type = "text",
  hint,
  error,
  id,
  testId,
  trailing,
  className,
  ...inputProps
}: FormFieldProps): ReactElement {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const hintId = `${fieldId}-hint`;
  const errorId = `${fieldId}-error`;
  // Rule: the error takes over the message slot, so the hint is not rendered
  // while an error is present and its id must not be referenced either.
  // aria-describedby therefore lists exactly the ids that exist in the DOM.
  const describedBy =
    error !== undefined ? errorId : hint !== undefined ? hintId : undefined;

  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <label
        htmlFor={fieldId}
        className={hideLabel ? "sr-only" : "text-xs text-muted"}
      >
        {label}
      </label>
      <div className="relative">
        <input
          {...inputProps}
          id={fieldId}
          type={type}
          aria-invalid={error !== undefined || undefined}
          aria-describedby={describedBy}
          data-testid={testId}
          className={cn(
            INPUT_BASE,
            trailing !== undefined ? "pr-12" : null,
            error !== undefined
              ? "border-danger focus-visible:ring-danger"
              : "border-line-strong focus-visible:ring-focus",
          )}
        />
        {trailing !== undefined ? (
          <span className="absolute inset-y-0 right-0.5 flex items-center">
            {trailing}
          </span>
        ) : null}
      </div>
      {error !== undefined ? (
        <p id={errorId} className="text-xs text-danger-fg">
          {error}
        </p>
      ) : hint !== undefined ? (
        <p id={hintId} className="text-xs text-faint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
