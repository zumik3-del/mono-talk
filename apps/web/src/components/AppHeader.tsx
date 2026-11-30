import type { MeResponse } from "@mono-talk/shared";
import { useI18n } from "../i18n";
import { ProfileButton } from "./ProfileButton";

export interface AppHeaderProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
  readonly compact?: boolean;
}

/** Signed-in header shared by the room list, the call and the admin screen. */
export function AppHeader({
  me,
  onLogout,
  onNavigate,
  compact = false,
}: AppHeaderProps) {
  const { t } = useI18n();

  return (
    <header className="flex items-center justify-between gap-3">
      <h1
        className={
          compact
            ? "min-w-0 truncate text-lg font-semibold tracking-tight"
            : "text-2xl font-semibold tracking-tight"
        }
      >
        {t("appName")}
      </h1>
      <ProfileButton me={me} onLogout={onLogout} onNavigate={onNavigate} />
    </header>
  );
}
