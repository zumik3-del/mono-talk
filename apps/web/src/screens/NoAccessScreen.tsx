import { useI18n } from "../i18n";
import { AuthShell } from "../components/AuthShell";
import { Button } from "../components/ui/Button";
import { SECTION_TITLE } from "../components/ui/heading";

/** Shown when the session is valid but the email left the allowlist. */
export function NoAccessScreen() {
  const { t } = useI18n();

  return (
    <AuthShell>
      <h2 className={SECTION_TITLE}>{t("noAccessTitle")}</h2>
      <p className="mt-2 text-sm text-secondary">{t("noAccessBody")}</p>
      <p className="mt-3 text-xs text-muted">{t("noAccessHint")}</p>
      <Button href="/login" variant="secondary" className="mt-6 w-full">
        {t("backToLogin")}
      </Button>
    </AuthShell>
  );
}
