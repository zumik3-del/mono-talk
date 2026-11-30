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
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-5 py-8">
        <AppHeader me={me} onLogout={onLogout} onNavigate={onNavigate} />

        <section>
          <h2 className="text-lg font-semibold">{t("roomsTitle")}</h2>
        </section>

        {loadError !== null ? (
          <div className="rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
            <p>{t("roomsLoadError")}</p>
            {loadError === "auth" ? (
              <p className="mt-1 text-rose-300/80">{t("loginExpired")}</p>
            ) : null}
            {loadError === "auth" ? (
              <button
                type="button"
                data-testid="rooms-relogin"
                onClick={onLogout}
                className="mt-2 rounded-md border border-rose-700 px-2 py-1 text-xs"
              >
                {t("backToLogin")}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  void reload();
                }}
                className="mt-2 rounded-md border border-rose-700 px-2 py-1 text-xs"
              >
                {t("retry")}
              </button>
            )}
          </div>
        ) : null}

        <section className="flex flex-col gap-2">
          {rooms === null ? (
            <p className="text-sm text-slate-500">{t("healthLoading")}</p>
          ) : rooms.length === 0 ? (
            <p className="text-sm text-slate-500">{t("roomsEmpty")}</p>
          ) : (
            rooms.map((room) => (
              <button
                key={room.id}
                type="button"
                data-testid={`room-${room.id}`}
                onClick={() => {
                  // Unlock the call audio inside the tap (design §8.5).
                  unlockAudio();
                  onNavigate(`/rooms/${room.id}`);
                }}
                className="flex items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 px-4 py-3 text-left transition-colors hover:border-slate-700"
              >
                <span className="min-w-0 truncate text-sm font-semibold">
                  {room.name}
                </span>
                <span
                  data-testid={`room-${room.id}-active`}
                  className="shrink-0 text-sm tabular-nums text-slate-400"
                >
                  {room.activeCount ?? "-"}/{MAX_PARTICIPANTS}
                </span>
              </button>
            ))
          )}
        </section>

        <section className="rounded-2xl border border-slate-800 p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-400">
            {t("roomCreateTitle")}
          </h2>
          {errorKey !== null ? (
            <p className="mb-3 rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
              {t(errorKey)}
            </p>
          ) : null}
          <form onSubmit={create} className="flex flex-wrap items-end gap-2">
            <input
              type="text"
              required
              maxLength={ROOM_NAME_MAX_LENGTH}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
              aria-label={t("roomCreateLabel")}
              placeholder={t("roomCreatePlaceholder")}
              className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50"
            >
              {t("roomCreateButton")}
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
