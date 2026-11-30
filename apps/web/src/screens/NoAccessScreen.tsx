import { useI18n } from "../i18n";
import { AuthShell } from "../components/AuthShell";

/** Shown when the session is valid but the email left the allowlist. */
export function NoAccessScreen() {
  const { t } = useI18n();

  return (
    <AuthShell>
      <h2 className="text-lg font-semibold">{t("noAccessTitle")}</h2>
      <p className="mt-2 text-sm text-slate-300">{t("noAccessBody")}</p>
      <p className="mt-3 text-xs text-slate-500">{t("noAccessHint")}</p>
      <a
        href="/login"
        className="mt-6 block rounded-xl border border-slate-700 px-4 py-3 text-center text-sm font-semibold text-slate-200"
      >
        {t("backToLogin")}
      </a>
    </AuthShell>
  );
}
