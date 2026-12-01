import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  MAX_PARTICIPANTS,
  ROOM_NAME_MAX_LENGTH,
  ROOM_NAME_MIN_LENGTH,
  type MeResponse,
  type RoomSummary,
} from "@mono-talk/shared";
import { ApiRequestError, isAuthFailure } from "../api/client";
import { createRoom, fetchRooms, renameRoom } from "../api/rooms";
import { AppHeader } from "../components/AppHeader";
import { errorMessageKey, useI18n, type MessageKey } from "../i18n";
import { unlockAudio } from "../transmit/audioUnlock";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { Card } from "../components/ui/Card";
import { Dialog } from "../components/ui/Dialog";
import { EmptyState } from "../components/ui/EmptyState";
import { FormField } from "../components/ui/FormField";
import { IconButton } from "../components/ui/IconButton";
import { SECTION_TITLE } from "../components/ui/heading";
import { cn } from "../components/ui/cn";
import { pickNameIdea } from "../rooms/nameIdea";

export interface RoomsScreenProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
}

function actionErrorKey(error: unknown): MessageKey {
  if (error instanceof ApiRequestError) {
    return errorMessageKey(error.code);
  }
  return "roomCreateError";
}

function renameFailureKey(error: unknown): MessageKey {
  if (error instanceof ApiRequestError) {
    return errorMessageKey(error.code);
  }
  return "roomRenameError";
}

/** Room list and creation (design §8.2). */
export function RoomsScreen({ me, onLogout, onNavigate }: RoomsScreenProps) {
  const { t } = useI18n();
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  /** `auth` means a retry cannot help: offer a fresh sign-in instead. */
  const [loadError, setLoadError] = useState<"auth" | "other" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [renameTarget, setRenameTarget] = useState<RoomSummary | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameErrorKey, setRenameErrorKey] = useState<MessageKey | null>(
    null,
  );

  const reload = useCallback(async (): Promise<void> => {
    setLoadError(null);
    try {
      setRooms(await fetchRooms());
    } catch (error) {
      // A 401/403 from the room lookup means the session is gone; the list
      // must send the rider back to sign-in instead of retrying the same
      // rejected cookie forever.
      setLoadError(isAuthFailure(error) ? "auth" : "other");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Occupancy changes while the rider is away (another tab, the call screen);
  // refresh whenever the list becomes visible again.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        void reload();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [reload]);

  const create = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmed = name.trim();
      if (trimmed.length === 0) {
        return;
      }
      setBusy(true);
      setErrorKey(null);
      try {
        const room = await createRoom(trimmed);
        unlockAudio();
        setName("");
        onNavigate(`/rooms/${room.id}`);
      } catch (error) {
        setErrorKey(actionErrorKey(error));
      } finally {
        setBusy(false);
      }
    },
    [name, onNavigate],
  );

  const randomizeName = useCallback((): void => {
    setName(pickNameIdea(t("roomNameIdeas")));
  }, [t]);

  const openRename = useCallback((room: RoomSummary): void => {
    setRenameTarget(room);
    setRenameName(room.name);
    setRenameErrorKey(null);
  }, []);

  const closeRename = useCallback((): void => {
    setRenameTarget(null);
  }, []);

  const submitRename = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      if (renameTarget === null) {
        return;
      }
      const trimmed = renameName.trim();
      if (trimmed.length === 0) {
        return;
      }
      setRenameBusy(true);
      setRenameErrorKey(null);
      try {
        const updated = await renameRoom(renameTarget.id, trimmed);
        setRooms((current) =>
          current === null
            ? current
            : current.map((room) => (room.id === updated.id ? updated : room)),
        );
        setRenameTarget(null);
      } catch (error) {
        setRenameErrorKey(renameFailureKey(error));
      } finally {
        setRenameBusy(false);
      }
    },
    [renameName, renameTarget],
  );

  return (
    <div className="min-h-screen bg-surface text-primary">
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-5 py-8">
        <AppHeader
          me={me}
          onLogout={onLogout}
          onNavigate={onNavigate}
          title={t("roomsTitle")}
        />

        {loadError !== null ? (
          <Callout
            tone="danger"
            title={t("roomsLoadError")}
            action={
              loadError === "auth" ? (
                <Button
                  testId="rooms-relogin"
                  variant="danger-quiet"
                  size="xs"
                  onClick={onLogout}
                >
                  {t("backToLogin")}
                </Button>
              ) : (
                <Button
                  variant="danger-quiet"
                  size="xs"
                  onClick={() => {
                    void reload();
                  }}
                >
                  {t("retry")}
                </Button>
              )
            }
          >
            {loadError === "auth" ? <p>{t("loginExpired")}</p> : null}
          </Callout>
        ) : null}

        <section className="flex flex-col gap-2">
          {rooms === null ? (
            <p className="text-sm text-muted">{t("healthLoading")}</p>
          ) : rooms.length === 0 ? (
            <EmptyState message={t("roomsEmpty")} />
          ) : (
            rooms.map((room) => (
              <Card
                key={room.id}
                variant="interactive"
                padding="none"
                className="flex items-stretch"
              >
                <button
                  type="button"
                  data-testid={`room-${room.id}`}
                  onClick={() => {
                    unlockAudio();
                    onNavigate(`/rooms/${room.id}`);
                  }}
                  className={cn(
                    "flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-2xl px-4 py-3 text-left",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface active:brightness-95",
                  )}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="min-w-0 truncate text-sm font-semibold">
                      {room.name}
                    </span>
                    {room.kind === "main" ? (
                      <Badge tone="accent" testId={`room-${room.id}-main`}>
                        {t("roomsMainBadge")}
                      </Badge>
                    ) : null}
                  </span>
                  <span
                    data-testid={`room-${room.id}-active`}
                    className="shrink-0 text-sm tabular-nums text-muted"
                  >
                    {room.activeCount === null
                      ? t("roomsActiveUnknown")
                      : `${room.activeCount}/${MAX_PARTICIPANTS}`}
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    className="size-4 shrink-0 text-muted"
                  >
                    <path
                      d="m8 5 5 5-5 5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                {room.kind === "main" && me.user.isAdmin ? (
                  <IconButton
                    label={t("roomRenameTitle")}
                    testId={`room-${room.id}-rename`}
                    className="my-auto mr-2"
                    onClick={() => {
                      openRename(room);
                    }}
                  >
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 20 20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      className="size-4"
                    >
                      <path
                        d="m13 3.5 3.5 3.5L7 16.5H3.5V13z"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </IconButton>
                ) : null}
              </Card>
            ))
          )}
        </section>

        <Dialog
          open={renameTarget !== null}
          onClose={closeRename}
          title={t("roomRenameTitle")}
          closeLabel={t("profileClose")}
          testId="room-rename-dialog"
        >
          <form onSubmit={submitRename} className="flex flex-col gap-3">
            {renameErrorKey !== null ? (
              <Callout tone="danger">{t(renameErrorKey)}</Callout>
            ) : null}
            <FormField
              type="text"
              label={t("roomRenameLabel")}
              required
              minLength={ROOM_NAME_MIN_LENGTH}
              maxLength={ROOM_NAME_MAX_LENGTH}
              value={renameName}
              onChange={(event) => {
                setRenameName(event.target.value);
              }}
              testId="room-rename-input"
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" busy={renameBusy}>
                {t("roomRenameSave")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={closeRename}
              >
                {t("roomRenameCancel")}
              </Button>
            </div>
          </form>
        </Dialog>

        <Card variant="flat" padding="md">
          <h2 className={cn(SECTION_TITLE, "mb-3")}>{t("roomCreateTitle")}</h2>
          {errorKey !== null ? (
            <Callout tone="danger" className="mb-3">
              {t(errorKey)}
            </Callout>
          ) : null}
          <form onSubmit={create} className="flex flex-wrap items-end gap-2">
            <FormField
              type="text"
              label={t("roomCreateLabel")}
              hideLabel
              required
              maxLength={ROOM_NAME_MAX_LENGTH}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
              placeholder={t("roomCreatePlaceholder")}
              testId="room-create-input"
              className="min-w-0 flex-1"
              trailing={
                <IconButton
                  label={t("roomRandomName")}
                  testId="room-create-random"
                  onClick={randomizeName}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    className="size-4"
                  >
                    <rect
                      x="3.25"
                      y="3.25"
                      width="13.5"
                      height="13.5"
                      rx="3.5"
                    />
                    <circle cx="7.25" cy="7.25" r="1" fill="currentColor" />
                    <circle cx="12.75" cy="7.25" r="1" fill="currentColor" />
                    <circle cx="7.25" cy="12.75" r="1" fill="currentColor" />
                    <circle cx="12.75" cy="12.75" r="1" fill="currentColor" />
                  </svg>
                </IconButton>
              }
            />
            <Button type="submit" busy={busy}>
              {t("roomCreateButton")}
            </Button>
          </form>
        </Card>
      </main>
    </div>
  );
}
