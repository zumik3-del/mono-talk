import { useEffect, useState, type FormEvent } from "react";
import type { AuthMethodsResponse } from "@mono-talk/shared";
import { errorMessageKey, useI18n, type MessageKey } from "../i18n";
import {
  devLogin,
  fetchLoginMethods,
  googleLoginUrl,
} from "../api/auth";
import { ApiRequestError } from "../api/client";
import { AuthShell } from "../components/AuthShell";

const ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  access_denied: "loginError_access_denied",
  state_mismatch: "loginError_state_mismatch",
  email_unverified: "loginError_email_unverified",
  not_allowed: "loginError_not_allowed",
  upstream_error: "loginError_upstream_error",
};

/** Server fallback until `GET /auth/methods` answers: keep the old Google path. */
const DEFAULT_METHODS: AuthMethodsResponse = { google: true, local: false };

function readErrorKey(): MessageKey | null {
  const code = new URLSearchParams(globalThis.location.search).get("error");
  if (code === null) {
    return null;
  }
  return ERROR_KEYS[code] ?? "errors.INTERNAL";
}

/** Maps a local-login API error to a message without exposing server text. */
function localErrorKey(code: string | null): MessageKey {
  if (code === "UNAUTHENTICATED") {
    return "loginError_bad_credentials";
  }
  if (code === "NOT_ALLOWED") {
    return "loginError_not_allowed";
  }
  if (code === "NOT_FOUND") {
    return "loginError_dev_disabled";
  }
  return errorMessageKey(code);
}

/**
 * Sign-in entry point.
 *
 * `GET /auth/methods` decides which forms to show: the Google redirect when an
 * OAuth client is configured, and - outside production - the test-only local
 * email/password form that shares the allowlist, session and CSRF paths.
 */
export function LoginScreen({ expired }: { expired: boolean }) {
  const { t } = useI18n();
  const errorKey = readErrorKey();
  const next =
    globalThis.location.pathname === "/login"
      ? "/"
      : globalThis.location.pathname;

  const [methods, setMethods] = useState<AuthMethodsResponse | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [localError, setLocalError] = useState<MessageKey | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchLoginMethods()
      .then((value) => {
        if (!cancelled) {
          setMethods(value);
        }
      })
      .catch(() => {
        // An older API or a proxy failure: fall back to the Google button.
        if (!cancelled) {
          setMethods(DEFAULT_METHODS);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const resolved = methods ?? DEFAULT_METHODS;

  const submitLocal = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setLocalError(null);
    devLogin(email, password)
      .then(() => {
        // The API set the normal session cookie; reload into the app so the
        // session-aware router picks it up.
        globalThis.location.assign(next);
      })
      .catch((error: unknown) => {
        const code = error instanceof ApiRequestError ? error.code : null;
        setLocalError(localErrorKey(code));
        setSubmitting(false);
      });
  };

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

      {resolved.google ? (
        <>
          <a
            href={googleLoginUrl(next)}
            className="mt-6 block rounded-xl bg-emerald-500 px-4 py-3 text-center text-sm font-semibold text-slate-950"
          >
            {t("loginButton")}
          </a>
          <p className="mt-3 text-xs text-slate-500">{t("loginHint")}</p>
        </>
      ) : null}

      {resolved.local ? (
        <form onSubmit={submitLocal} className="mt-6 flex flex-col gap-3">
          {resolved.google ? (
            <p className="text-center text-xs uppercase tracking-wide text-slate-600">
              {t("loginOr")}
            </p>
          ) : null}
          <label className="text-xs text-slate-500">
            {t("loginEmailLabel")}
            <input
              type="email"
              required
              autoComplete="username"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
            />
          </label>
          <label className="text-xs text-slate-500">
            {t("loginPasswordLabel")}
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
            />
          </label>
          {localError !== null ? (
            <p className="rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
              {t(localError)}
            </p>
          ) : null}
          <button
            type="submit"
            disabled={submitting}
            className="rounded-xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-slate-950 disabled:opacity-50"
          >
            {t("loginLocalButton")}
          </button>
          <p className="text-xs text-slate-500">{t("loginLocalHint")}</p>
        </form>
      ) : null}
    </AuthShell>
  );
}
