import { useCallback, useEffect, useState } from "react";
import type { HealthResponse, MeResponse } from "@mono-talk/shared";
import { fetchHealth } from "../api/health";
import { LocaleSwitch } from "../components/LocaleSwitch";
import { useI18n } from "../i18n";

type HealthState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly health: HealthResponse }
  | { readonly kind: "error" };

function formatUptime(
  seconds: number,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes > 0
    ? t("uptimeWithMinutes", { minutes, seconds: rest })
    : t("uptimeSeconds", { seconds: rest });
}

export interface HomeScreenProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
}

/** Signed-in landing screen: skeleton PTT control, session and API status. */
export function HomeScreen({ me, onLogout, onNavigate }: HomeScreenProps) {
  const { t } = useI18n();
  const [state, setState] = useState<HealthState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    fetchHealth(controller.signal)
      .then((health) => {
        setState({ kind: "ready", health });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        console.error("health request failed", error);
        setState({ kind: "error" });
      });
    return () => {
      controller.abort();
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setAttempt((current) => current + 1);
  }, []);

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

        <section className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-800 p-3 text-xs text-slate-400">
          <span className="min-w-0 flex-1 truncate">
            {t("signedInAs", { email: me.user.email })}
          </span>
          {me.user.isAdmin ? (
            <button
              type="button"
              onClick={() => {
                onNavigate("/admin");
              }}
              className="rounded-md border border-emerald-700 px-2 py-1 font-semibold text-emerald-400"
            >
              {t("navAdmin")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onLogout}
            className="rounded-md border border-slate-700 px-2 py-1 text-slate-300"
          >
            {t("logout")}
          </button>
        </section>

        {/*
          TODO(ptt): replace with the real push-to-talk control - pointer
          events, audio capture and LiveKit publishing.
        */}
        <section className="flex flex-col items-center gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <button
            type="button"
            disabled
            className="grid h-36 w-36 place-items-center rounded-full border border-slate-700 bg-slate-800 text-sm font-semibold text-slate-300"
          >
            {t("pttLabel")}
          </button>
          <p className="text-center text-xs text-slate-500">{t("pttHint")}</p>
        </section>

        <section className="rounded-2xl border border-slate-800 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-400">
              {t("healthTitle")}
            </h2>
            {state.kind === "error" ? (
              <button
                type="button"
                onClick={retry}
                className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300"
              >
                {t("healthRetry")}
              </button>
            ) : null}
          </div>

          {state.kind === "loading" ? (
            <p className="text-sm text-slate-400">{t("healthLoading")}</p>
          ) : null}

          {state.kind === "error" ? (
            <p className="text-sm text-rose-400">{t("healthError")}</p>
          ) : null}

          {state.kind === "ready" ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-slate-500">{t("healthStatus")}</dt>
              <dd className="font-mono text-emerald-400">
                {state.health.status}
              </dd>
              <dt className="text-slate-500">{t("healthVersion")}</dt>
              <dd className="font-mono">{state.health.version}</dd>
              <dt className="text-slate-500">{t("healthUptime")}</dt>
              <dd className="font-mono">
                {formatUptime(state.health.uptime, t)}
              </dd>
            </dl>
          ) : null}
        </section>

        <footer className="mt-auto text-center text-xs text-slate-600">
          {t("footerNote")}
        </footer>
      </main>
    </div>
  );
}
