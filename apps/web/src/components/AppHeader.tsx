import type { MeResponse } from "@mono-talk/shared";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { ProfileButton } from "./ProfileButton";
import { PAGE_TITLE } from "./ui/heading";

export interface AppHeaderProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
  /** Page title; defaults to the app name. */
  readonly title?: ReactNode;
  /** One line of context rendered under the title. */
  readonly subtitle?: ReactNode;
  /** Extra controls rendered before the profile trigger. */
  readonly actions?: ReactNode;
  /** Compact variant for the in-call header. */
  readonly compact?: boolean;
}

/**
 * Signed-in header shared by the room list, the call and the admin screen.
 *
 * One page title per screen, an optional subtitle and an `actions` slot, so a
 * screen no longer re-implements the header when it needs its own title or an
 * extra control.
 */
export function AppHeader({
  me,
  onLogout,
  onNavigate,
  title,
  subtitle,
  actions,
  compact = false,
}: AppHeaderProps) {
  const { t } = useI18n();

  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1
          className={
            compact
              ? "min-w-0 truncate text-lg font-semibold tracking-tight"
              : PAGE_TITLE
          }
        >
          {title ?? t("appName")}
        </h1>
        {subtitle !== undefined ? (
          <p className="mt-1 text-sm text-muted">{subtitle}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {actions}
        <ProfileButton me={me} onLogout={onLogout} onNavigate={onNavigate} />
      </div>
    </header>
  );
}
