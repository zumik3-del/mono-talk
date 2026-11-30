import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { LocaleSwitch } from "./LocaleSwitch";
import { Card } from "./ui/Card";
import { PAGE_TITLE } from "./ui/heading";

/**
 * Centred card used by the pre-session screens (login, no access, forbidden,
 * loading and session errors). The locale switch lives here, so a signed-out
 * or forbidden rider can always change language.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  const { t } = useI18n();

  return (
    <div className="min-h-screen bg-surface text-primary">
      <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 px-5 py-8">
        <header className="flex items-start justify-between gap-4">
          <h1 className={PAGE_TITLE}>{t("appName")}</h1>
          <LocaleSwitch />
        </header>
        <Card variant="raised" padding="lg">
          {children}
        </Card>
      </main>
    </div>
  );
}
