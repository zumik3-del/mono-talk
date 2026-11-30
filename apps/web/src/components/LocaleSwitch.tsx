import { LOCALES, useI18n } from "../i18n";
import { Button } from "./ui/Button";

/**
 * ru/en toggle shared by every screen.
 *
 * Two 44px `Button` targets in one bordered group: the active locale is the
 * primary fill, the other the ghost variant, so hover, active and focus-visible
 * feedback comes from the shared control rather than from local styles.
 */
export function LocaleSwitch() {
  const { locale, setLocale, t } = useI18n();

  return (
    <div
      className="inline-flex items-center gap-1 rounded-lg border border-line p-1"
      role="group"
      aria-label={t("languageLabel")}
    >
      {LOCALES.map((code) => (
        <Button
          key={code}
          size="xs"
          variant={code === locale ? "primary" : "ghost"}
          onClick={() => {
            setLocale(code);
          }}
          aria-pressed={code === locale}
          aria-label={t("switchTo", { language: code.toUpperCase() })}
        >
          {code.toUpperCase()}
        </Button>
      ))}
    </div>
  );
}
