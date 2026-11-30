import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  AdminAllowlistEntry,
  AdminUserEntry,
  MeResponse,
} from "@mono-talk/shared";
import {
  addAllowedEmail,
  fetchAdminUsers,
  fetchAllowlist,
  removeAllowedEmail,
  revokeUser,
} from "../api/auth";
import { ApiRequestError } from "../api/client";
import { AppHeader } from "../components/AppHeader";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { Card } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { FormField } from "../components/ui/FormField";
import { SECTION_TITLE } from "../components/ui/heading";
import { cn } from "../components/ui/cn";
import {
  errorMessageKey,
  useI18n,
  type MessageKey,
} from "../i18n";

/** The one admin action currently in flight; every other control stays live. */
type BusyAction =
  | { readonly kind: "add" }
  | { readonly kind: "remove"; readonly email: string }
  | { readonly kind: "revoke"; readonly userId: string };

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
  const [busy, setBusy] = useState<BusyAction | null>(null);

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
      setBusy({ kind: "add" });
      setErrorKey(null);
      try {
        await addAllowedEmail(trimmed);
        setEmail("");
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(null);
      }
    },
    [email, reload],
  );

  const remove = useCallback(
    async (target: string): Promise<void> => {
      setBusy({ kind: "remove", email: target });
      setErrorKey(null);
      try {
        await removeAllowedEmail(target);
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(null);
      }
    },
    [reload],
  );

  const revoke = useCallback(
    async (target: string): Promise<void> => {
      setBusy({ kind: "revoke", userId: target });
      setErrorKey(null);
      try {
        await revokeUser(target);
        await reload();
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(null);
      }
    },
    [reload],
  );

  return (
    <div className="min-h-screen bg-surface text-primary">
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-5 py-8">
        <AppHeader
          me={me}
          onLogout={onLogout}
          onNavigate={onNavigate}
          title={t("adminTitle")}
          subtitle={t("adminSubtitle")}
          actions={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                onNavigate("/");
              }}
            >
              {t("navHome")}
            </Button>
          }
        />

        {loadError ? (
          <Callout tone="danger">{t("adminLoadError")}</Callout>
        ) : null}
        {errorKey !== null ? (
          <Callout tone="danger">{t(errorKey)}</Callout>
        ) : null}

        <Card variant="flat" padding="md">
          <h2 className={cn(SECTION_TITLE, "mb-3")}>
            {t("adminAllowlistTitle")}
          </h2>

          <form onSubmit={add} className="mb-4 flex flex-wrap items-end gap-2">
            <FormField
              type="email"
              label={t("adminAddEmailLabel")}
              required
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
              placeholder={t("adminAddEmailPlaceholder")}
              className="min-w-0 flex-1"
            />
            <Button
              type="submit"
              busy={busy?.kind === "add"}
            >
              {t("adminAddButton")}
            </Button>
          </form>

          {entries === null ? (
            <p className="text-sm text-muted">{t("healthLoading")}</p>
          ) : entries.length === 0 ? (
            <EmptyState message={t("adminNoAllowlist")} />
          ) : (
            <ul className="flex flex-col gap-2">
              {entries.map((entry) => {
                const isAdminEmail = entry.email === me.user.email;
                const removing =
                  busy?.kind === "remove" && busy.email === entry.email;
                return (
                  <li
                    key={entry.email}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {entry.email}
                      </p>
                      <p className="text-xs text-muted">
                        {entry.addedBy === null
                          ? t("adminAddedBySystem")
                          : t("adminAddedBy", {
                              name: entry.addedBy.name,
                            })}{" "}
                        · {formatDate(entry.createdAt, locale, t("adminNever"))}
                      </p>
                      {entry.lastLoginAt !== null ? (
                        <p className="text-xs text-muted">
                          {t("adminUserLastLogin")}:{" "}
                          {formatDate(
                            entry.lastLoginAt,
                            locale,
                            t("adminNever"),
                          )}
                        </p>
                      ) : null}
                    </div>
                    <Badge>
                      {entry.source === "bootstrap"
                        ? t("adminSourceBootstrap")
                        : t("adminSourceAdmin")}
                    </Badge>
                    <Button
                      variant="danger-quiet"
                      size="xs"
                      busy={removing}
                      disabled={isAdminEmail}
                      onClick={() => {
                        void remove(entry.email);
                      }}
                    >
                      {t("adminRemove")}
                    </Button>
                    {isAdminEmail ? (
                      <p className="basis-full text-xs text-muted">
                        {t("adminCannotRemoveAdmin")}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card variant="flat" padding="md">
          <h2 className={cn(SECTION_TITLE, "mb-3")}>{t("adminUsersTitle")}</h2>
          {users === null ? (
            <p className="text-sm text-muted">{t("healthLoading")}</p>
          ) : users.length === 0 ? (
            <EmptyState message={t("adminEmptyUsers")} />
          ) : (
            <ul className="flex flex-col gap-2">
              {users.map((user) => {
                const revoking =
                  busy?.kind === "revoke" && busy.userId === user.id;
                return (
                  <li
                    key={user.id}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {user.email}
                        {user.isAdmin ? (
                          <Badge tone="accent" className="ml-2">
                            {t("adminUserAdminBadge")}
                          </Badge>
                        ) : null}
                      </p>
                      <p className="text-xs text-muted">
                        {user.name.length > 0 ? `${user.name} · ` : ""}
                        {t("adminUserLastLogin")}:{" "}
                        {formatDate(user.lastLoginAt, locale, t("adminNever"))}
                        {" · "}
                        {t("adminUserSessions")}: {user.sessionCount}
                      </p>
                    </div>
                    <Button
                      variant="danger-quiet"
                      size="xs"
                      busy={revoking}
                      disabled={user.sessionCount === 0}
                      onClick={() => {
                        void revoke(user.id);
                      }}
                    >
                      {t("adminRevoke")}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </main>
    </div>
  );
}
