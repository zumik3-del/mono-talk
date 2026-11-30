import type { MeResponse } from "@mono-talk/shared";
import { LocaleSwitch } from "./LocaleSwitch";
import { useI18n } from "../i18n";

export interface AppHeaderProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
  readonly compact?: boolean;
}

/** Signed-in header shared by the room list and the admin screen. */
export function AppHeader({
  me,
  onLogout,
  onNavigate,
  compact = false,
}: AppHeaderProps) {
  const { t } = useI18n();

  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1
          className={
            compact
              ? "text-lg font-semibold tracking-tight"
              : "text-2xl font-semibold tracking-tight"
          }
        >
          {t("appName")}
        </h1>
        {compact ? null : (
          <p className="text-sm text-slate-400">{t("tagline")}</p>
        )}
        <p className="mt-1 text-xs text-slate-500">
          {t("signedInAs", { email: me.user.email })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <LocaleSwitch />
        {me.user.isAdmin ? (
          <button
            type="button"
            onClick={() => {
              onNavigate("/admin");
            }}
            className="rounded-md border border-emerald-700 px-2 py-1 text-xs font-semibold text-emerald-400"
          >
            {t("navAdmin")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={onLogout}
          className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300"
        >
          {t("logout")}
        </button>
      </div>
    </header>
  );
}
