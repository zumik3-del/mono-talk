import type { MessageKey } from "../i18n";
import { useI18n } from "../i18n";
import { googleLoginUrl } from "../api/auth";
import { AuthShell } from "../components/AuthShell";

const ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  access_denied: "loginError_access_denied",
  state_mismatch: "loginError_state_mismatch",
  email_unverified: "loginError_email_unverified",
  not_allowed: "loginError_not_allowed",
  upstream_error: "loginError_upstream_error",
};

function readErrorKey(): MessageKey | null {
  const code = new URLSearchParams(globalThis.location.search).get("error");
  if (code === null) {
    return null;
  }
  return ERROR_KEYS[code] ?? "errors.INTERNAL";
}

/** Google sign-in entry point, with an i18n message for each callback error. */
export function LoginScreen({ expired }: { expired: boolean }) {
  const { t } = useI18n();
  const errorKey = readErrorKey();
  const next =
    globalThis.location.pathname === "/login"
      ? "/"
      : globalThis.location.pathname;

  return (
    <AuthShell>
      <h2 className="text-lg font-semibold">{t("loginTitle")}</h2>
      <p className="mt-2 text-sm text-slate-400">{t("loginSubtitle")}</p>

      {expired ? (
        <p className="mt-4 rounded-lg border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-300">
          {t("loginExpired")}
        </p>
      ) : null}

      {errorKey !== null ? (
        <p className="mt-4 rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
          {t(errorKey)}
        </p>
      ) : null}

      <a
        href={googleLoginUrl(next)}
        className="mt-6 block rounded-xl bg-emerald-500 px-4 py-3 text-center text-sm font-semibold text-slate-950"
      >
        {t("loginButton")}
      </a>
      <p className="mt-3 text-xs text-slate-500">{t("loginHint")}</p>
    </AuthShell>
  );
}
