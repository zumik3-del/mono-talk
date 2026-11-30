import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AdminAllowlistEntry, MeResponse } from "@mono-talk/shared";
import {
  addAllowedEmail,
  fetchAdminUsers,
  fetchAllowlist,
  removeAllowedEmail,
  revokeUser,
  type AdminUserEntry,
} from "../api/auth";
import { ApiRequestError } from "../api/client";
import {
  errorMessageKey,
  useI18n,
  type MessageKey,
} from "../i18n";

function formatDate(
  iso: string | null,
  locale: string,
  never: string,
): string {
  if (iso === null) {
    return never;
  }
  return new Intl.DateTimeFormat(locale === "ru" ? "ru-RU" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

function actionErrorKey(error: unknown): MessageKey {
  if (error instanceof ApiRequestError) {
    return errorMessageKey(error.code);
  }
  return "adminActionError";
}

export interface AdminScreenProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
}

/** Admin surface: allowlist and users (design §5.2 endpoints 16-20). */
export function AdminScreen({ me, onLogout, onNavigate }: AdminScreenProps) {
  const { t, locale } = useI18n();
  const [entries, setEntries] = useState<AdminAllowlistEntry[] | null>(null);
  const [users, setUsers] = useState<AdminUserEntry[] | null>(null);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    setLoadError(false);
    try {
      const [nextEntries, nextUsers] = await Promise.all([
        fetchAllowlist(),
        fetchAdminUsers(),
      ]);
      setEntries(nextEntries);
      setUsers(nextUsers);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const add = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmed = email.trim();
      if (trimmed.length === 0) {
        return;
      }
      setBusy(true);
      setErrorKey(null);
      try {
        await addAllowedEmail(trimmed);
        setEmail("");
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(false);
      }
    },
    [email, reload],
  );

  const remove = useCallback(
    async (target: string): Promise<void> => {
      setBusy(true);
      setErrorKey(null);
      try {
        await removeAllowedEmail(target);
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  const revoke = useCallback(
    async (target: string): Promise<void> => {
      setBusy(true);
      setErrorKey(null);
      try {
        await revokeUser(target);
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-5 py-8">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {t("adminTitle")}
            </h1>
            <p className="text-sm text-slate-400">{t("adminSubtitle")}</p>
            <p className="mt-1 text-xs text-slate-500">
              {t("signedInAs", { email: me.user.email })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onNavigate("/");
              }}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300"
            >
              {t("navHome")}
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300"
            >
              {t("logout")}
            </button>
          </div>
        </header>

        {loadError ? (
          <p className="rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
            {t("adminLoadError")}
          </p>
        ) : null}
        {errorKey !== null ? (
          <p className="rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
            {t(errorKey)}
          </p>
        ) : null}

        <section className="rounded-2xl border border-slate-800 p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-400">
            {t("adminAllowlistTitle")}
          </h2>

          <form onSubmit={add} className="mb-4 flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 text-xs text-slate-500">
              {t("adminAddEmailLabel")}
              <input
                type="email"
                required
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                }}
                placeholder={t("adminAddEmailPlaceholder")}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50"
            >
              {t("adminAddButton")}
            </button>
          </form>

          {entries === null ? (
            <p className="text-sm text-slate-500">{t("healthLoading")}</p>
          ) : entries.length === 0 ? (
            <p className="text-sm text-slate-500">{t("adminNoAllowlist")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {entries.map((entry) => {
                const isAdminEmail = entry.email === me.user.email;
                return (
                  <li
                    key={entry.email}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {entry.email}
                      </p>
                      <p className="text-xs text-slate-500">
                        {entry.addedBy === null
                          ? t("adminAddedBySystem")
                          : t("adminAddedBy", {
                              name: entry.addedBy.name,
                            })}{" "}
                        · {formatDate(entry.createdAt, locale, t("adminNever"))}
                      </p>
                      {entry.lastLoginAt !== null ? (
                        <p className="text-xs text-slate-500">
                          {t("adminUserLastLogin")}:{" "}
                          {formatDate(
                            entry.lastLoginAt,
                            locale,
                            t("adminNever"),
                          )}
                        </p>
                      ) : null}
                    </div>
                    <span className="rounded-full border border-slate-700 px-2 py-0.5 text-[10px] uppercase tracking-wide text-slate-400">
                      {entry.source === "bootstrap"
                        ? t("adminSourceBootstrap")
                        : t("adminSourceAdmin")}
                    </span>
                    <button
                      type="button"
                      disabled={busy || isAdminEmail}
                      title={
                        isAdminEmail
                          ? t("adminCannotRemoveAdmin")
                          : undefined
                      }
                      onClick={() => {
                        void remove(entry.email);
                      }}
                      className="rounded-md border border-rose-800 px-2 py-1 text-xs text-rose-300 disabled:opacity-40"
                    >
                      {t("adminRemove")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="rounded-2xl border border-slate-800 p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-400">
            {t("adminUsersTitle")}
          </h2>
          {users === null ? (
            <p className="text-sm text-slate-500">{t("healthLoading")}</p>
          ) : users.length === 0 ? (
            <p className="text-sm text-slate-500">{t("adminEmptyUsers")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {users.map((user) => (
                <li
                  key={user.id}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {user.email}
                      {user.isAdmin ? (
                        <span className="ml-2 rounded-full border border-emerald-700 px-2 py-0.5 text-[10px] uppercase tracking-wide text-emerald-400">
                          {t("adminUserAdminBadge")}
                        </span>
                      ) : null}
                    </p>
                    <p className="text-xs text-slate-500">
                      {user.name.length > 0 ? `${user.name} · ` : ""}
                      {t("adminUserLastLogin")}:{" "}
                      {formatDate(user.lastLoginAt, locale, t("adminNever"))}
                      {" · "}
                      {t("adminUserSessions")}: {user.sessionCount}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy || user.sessionCount === 0}
                    onClick={() => {
                      void revoke(user.id);
                    }}
                    className="rounded-md border border-rose-800 px-2 py-1 text-xs text-rose-300 disabled:opacity-40"
                  >
                    {t("adminRevoke")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <footer className="mt-auto text-center text-xs text-slate-600">
          {t("footerNote")}
        </footer>
      </main>
    </div>
  );
}
