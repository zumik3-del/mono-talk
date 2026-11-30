import type { ReactElement, ReactNode } from "react";
import { cn } from "./cn";

export interface EmptyStateProps {
  /** Optional headline; the message alone is enough for a short notice. */
  readonly title?: ReactNode;
  /** The empty-state copy, e.g. "No rooms yet". */
  readonly message: ReactNode;
  /** Optional action slot, e.g. a `Button` that creates the first item. */
  readonly action?: ReactNode;
  /** Extra classes appended to the token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
}

/**
 * "Nothing here yet" placeholder for lists and canvases.
 *
 * A dashed `line-faint` box on the soft surface, with the message and an
 * optional action slot stacked under it.
 */
export function EmptyState({
  title,
  message,
  action,
  className,
  testId,
}: EmptyStateProps): ReactElement {
  return (
    <div
      className={cn(
        "flex flex-col items-start gap-2 rounded-2xl border border-dashed border-line-faint bg-surface-soft px-4 py-6 text-sm text-muted",
        className,
      )}
      data-testid={testId}
    >
      {title !== undefined ? (
        <p className="font-semibold text-secondary">{title}</p>
      ) : null}
      <p>{message}</p>
      {action !== undefined ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}
