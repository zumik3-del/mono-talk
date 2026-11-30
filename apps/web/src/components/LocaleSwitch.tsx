import { LOCALES, useI18n } from "../i18n";

/** ru/en toggle shared by every screen. */
export function LocaleSwitch() {
  const { locale, setLocale, t } = useI18n();

  return (
    <div
      className="flex gap-1 rounded-full border border-slate-800 p-1"
      role="group"
      aria-label={t("languageLabel")}
    >
      {LOCALES.map((code) => (
        <button
          key={code}
          type="button"
          onClick={() => {
            setLocale(code);
          }}
          aria-pressed={code === locale}
          aria-label={t("switchTo", { language: code.toUpperCase() })}
          className={
            code === locale
              ? "rounded-full bg-emerald-500 px-3 py-1 text-xs font-semibold text-slate-950"
              : "rounded-full px-3 py-1 text-xs font-semibold text-slate-400"
          }
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
