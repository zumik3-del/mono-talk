import type { ReactNode } from "react";
import { LocaleSwitch } from "../components/LocaleSwitch";
import { useI18n } from "../i18n";

/** Centred card used by the pre-session screens (login, no access, errors). */
export function AuthShell({ children }: { children: ReactNode }) {
  const { t } = useI18n();

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 px-5 py-8">
        <header className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {t("appName")}
            </h1>
            <p className="text-sm text-slate-400">{t("tagline")}</p>
          </div>
          <LocaleSwitch />
        </header>
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          {children}
        </section>
        <footer className="mt-auto text-center text-xs text-slate-600">
          {t("footerNote")}
        </footer>
      </main>
    </div>
  );
}
