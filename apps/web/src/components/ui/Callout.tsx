import type { ReactElement, ReactNode } from "react";
import { cn } from "./cn";

/** Semantic tone of a `Callout`; each maps to a token line/wash/fg triple. */
export type CalloutTone = "neutral" | "info" | "warning" | "danger";

const BASE = "rounded-lg border px-3 py-2 text-sm";

const TONES: Readonly<Record<CalloutTone, string>> = {
  neutral: "border-neutral-line bg-neutral-wash text-neutral-fg",
  info: "border-info-line bg-info-wash text-info-fg",
  warning: "border-warning-line bg-warning-wash text-warning-fg",
  danger: "border-danger-line bg-danger-wash text-danger-fg",
};

/** Live-region role per tone: errors assert, softer tones announce politely. */
const ROLES: Readonly<Record<CalloutTone, "alert" | "status">> = {
  neutral: "status",
  info: "status",
  warning: "status",
  danger: "alert",
};

export interface CalloutProps {
  /** Tone; defaults to `neutral`. */
  readonly tone?: CalloutTone;
  /** Optional headline above the message. */
  readonly title?: ReactNode;
  /** The message body. */
  readonly children?: ReactNode;
  /** Action slot, e.g. a retry `Button`, rendered under the message. */
  readonly action?: ReactNode;
  /** Overrides the tone's live-region role. */
  readonly role?: "alert" | "status" | "none";
  /** Extra classes appended to the tone's token classes. */
  readonly className?: string;
  /** Sets `data-testid` for e2e and unit tests. */
  readonly testId?: string;
}

/**
 * Inline message block for errors, warnings and hints.
 *
 * Colours come from the `neutral`/`info`/`warning`/`danger` token triples, so a
 * second theme restyles it without a markup change. Danger is an assertive
 * live region, the softer tones a polite one, and `action` hosts a recovery
 * control such as a retry button.
 */
export function Callout({
  tone = "neutral",
  title,
  children,
  action,
  role,
  className,
  testId,
}: CalloutProps): ReactElement {
  const resolvedRole = role ?? ROLES[tone];
  return (
    <div
      role={resolvedRole === "none" ? undefined : resolvedRole}
      className={cn(BASE, TONES[tone], className)}
      data-testid={testId}
    >
      {title !== undefined ? <p className="font-semibold">{title}</p> : null}
      {children !== undefined ? (
        <div className={title !== undefined ? "mt-1" : undefined}>
          {children}
        </div>
      ) : null}
      {action !== undefined ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
