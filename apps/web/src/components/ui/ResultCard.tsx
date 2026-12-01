import type { ReactElement, ReactNode } from "react";
import { Button } from "./Button";
import { cn } from "./cn";

/** Tone of a `ResultCard`: `neutral` for terminal states, red for failures. */
export type ResultTone = "neutral" | "info" | "warning" | "danger";

/** One labelled action of a `ResultCard`. */
export interface ResultAction {
  readonly label: string;
  readonly onClick: () => void;
}

const TONES: Readonly<
  Record<ResultTone, { readonly card: string; readonly title: string; readonly hint: string }>
> = {
  neutral: {
    card: "border-line bg-surface-soft",
    title: "text-primary",
    hint: "text-muted",
  },
  info: {
    card: "border-info-line bg-info-wash",
    title: "text-info-fg",
    hint: "text-info-fg",
  },
  warning: {
    card: "border-warning-line bg-warning-wash",
    title: "text-warning-fg",
    hint: "text-warning-fg",
  },
  danger: {
    card: "border-danger-line bg-danger-wash",
    title: "text-danger-fg",
    hint: "text-danger-fg",
  },
};

export interface ResultCardProps {
  /** Tone; defaults to `neutral`. */
  readonly tone?: ResultTone;
  readonly title: ReactNode;
  /** Optional explanatory line under the title. */
  readonly hint?: ReactNode;
  /** Optional primary action, e.g. retry; rendered first. */
  readonly retry?: ResultAction;
  /** Optional secondary action, e.g. back to the room list. */
  readonly back?: ResultAction;
  /** Extra classes appended to the tone's token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
}

/**
 * Full-width outcome panel that replaces the duplicated error and terminal
 * cards: a title, an optional hint and up to two actions.
 *
 * `neutral` fits "the call ended" style states; `danger` fits a failed join or
 * a lost connection and switches both actions to danger styling, so the same
 * component covers the terminal and error paths of a screen.
 */
export function ResultCard({
  tone = "neutral",
  title,
  hint,
  retry,
  back,
  className,
  testId,
}: ResultCardProps): ReactElement {
  const palette = TONES[tone];
  const hasActions = retry !== undefined || back !== undefined;
  return (
    <section
      className={cn("rounded-2xl border p-6", palette.card, className)}
      data-testid={testId}
    >
      <h3 className={cn("text-lg font-semibold", palette.title)}>{title}</h3>
      {hint !== undefined ? (
        <p className={cn("mt-2 text-sm", palette.hint)}>{hint}</p>
      ) : null}
      {hasActions ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {retry !== undefined ? (
            <Button
              variant={tone === "danger" ? "danger" : "primary"}
              onClick={retry.onClick}
            >
              {retry.label}
            </Button>
          ) : null}
          {back !== undefined ? (
            <Button
              variant={tone === "danger" ? "danger-quiet" : "secondary"}
              onClick={back.onClick}
            >
              {back.label}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
