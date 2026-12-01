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
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { FormField } from "../components/ui/FormField";
import { EYEBROW, SECTION_TITLE } from "../components/ui/heading";
import { cn } from "../components/ui/cn";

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
      <h2 className={SECTION_TITLE}>{t("loginTitle")}</h2>
      <p className="mt-2 text-sm text-secondary">{t("loginSubtitle")}</p>

      {expired ? (
        <Callout tone="warning" className="mt-4">
          {t("loginExpired")}
        </Callout>
      ) : null}

      {errorKey !== null ? (
        <Callout tone="danger" className="mt-4">
          {t(errorKey)}
        </Callout>
      ) : null}

      {resolved.google ? (
        <>
          <Button href={googleLoginUrl(next)} className="mt-6 w-full">
            {t("loginButton")}
          </Button>
          <p className="mt-3 text-xs text-muted">{t("loginHint")}</p>
        </>
      ) : null}

      {resolved.local ? (
        <form onSubmit={submitLocal} className="mt-6 flex flex-col gap-3">
          {resolved.google ? (
            <p className={cn(EYEBROW, "text-center")}>{t("loginOr")}</p>
          ) : null}
          <FormField
            type="email"
            label={t("loginEmailLabel")}
            required
            autoComplete="username"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
          <FormField
            type="password"
            label={t("loginPasswordLabel")}
            required
            autoComplete="current-password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
          {localError !== null ? (
            <Callout tone="danger">{t(localError)}</Callout>
          ) : null}
          <Button type="submit" busy={submitting} className="w-full">
            {t("loginLocalButton")}
          </Button>
          <p className="text-xs text-muted">{t("loginLocalHint")}</p>
        </form>
      ) : null}
    </AuthShell>
  );
}
