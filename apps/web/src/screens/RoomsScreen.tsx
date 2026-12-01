import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  MAX_PARTICIPANTS,
  ROOM_NAME_MAX_LENGTH,
  type MeResponse,
  type RoomSummary,
} from "@mono-talk/shared";
import { ApiRequestError, isAuthFailure } from "../api/client";
import { createRoom, fetchRooms } from "../api/rooms";
import { AppHeader } from "../components/AppHeader";
import { errorMessageKey, useI18n, type MessageKey } from "../i18n";
import { unlockAudio } from "../transmit/audioUnlock";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { Card } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { FormField } from "../components/ui/FormField";
import { SECTION_TITLE } from "../components/ui/heading";
import { cn } from "../components/ui/cn";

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

/** Room list and creation (design §8.2). */
export function RoomsScreen({ me, onLogout, onNavigate }: RoomsScreenProps) {
  const { t } = useI18n();
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  /** `auth` means a retry cannot help: offer a fresh sign-in instead. */
  const [loadError, setLoadError] = useState<"auth" | "other" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);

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
                testId={`room-${room.id}`}
                onClick={() => {
                  // Unlock the call audio inside the tap (design §8.5).
                  unlockAudio();
                  onNavigate(`/rooms/${room.id}`);
                }}
                className={cn(
                  "flex min-h-11 items-center gap-3 px-4 py-3",
                  // Card's button form carries hover; the shared control
                  // states add the focus ring and the press feedback.
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface active:brightness-95",
                )}
              >
                <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                  {room.name}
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
              </Card>
            ))
          )}
        </section>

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
              className="min-w-0 flex-1"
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
