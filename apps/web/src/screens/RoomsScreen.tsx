import { useCallback, useEffect, useState, type FormEvent } from "react";
import { MAX_PARTICIPANTS, ROOM_NAME_MAX_LENGTH, type MeResponse, type RoomSummary } from "@mono-talk/shared";
import { ApiRequestError } from "../api/client";
import { createRoom, fetchRooms } from "../api/rooms";
import { AppHeader } from "../components/AppHeader";
import { errorMessageKey, useI18n, type MessageKey } from "../i18n";
import { participantCountKey } from "../i18n/plural";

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
  const { t, locale } = useI18n();
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    setLoadError(false);
    try {
      setRooms(await fetchRooms());
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void reload();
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
          <p className="text-sm text-slate-400">{t("roomsSubtitle")}</p>
        </section>

        {loadError ? (
          <div className="rounded-lg border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
            <p>{t("roomsLoadError")}</p>
            <button
              type="button"
              onClick={() => {
                void reload();
              }}
              className="mt-2 rounded-md border border-rose-700 px-2 py-1 text-xs"
            >
              {t("retry")}
            </button>
          </div>
        ) : null}

        <section className="flex flex-col gap-2">
          {rooms === null ? (
            <p className="text-sm text-slate-500">{t("healthLoading")}</p>
          ) : rooms.length === 0 ? (
            <p className="text-sm text-slate-500">{t("roomsEmpty")}</p>
          ) : (
            rooms.map((room) => {
              const active = room.activeCount;
              return (
                <button
                  key={room.id}
                  type="button"
                  data-testid={`room-${room.id}`}
                  onClick={() => {
                    onNavigate(`/rooms/${room.id}`);
                  }}
                  className="flex items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/60 px-4 py-3 text-left transition-colors hover:border-slate-700"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">
                      {room.name}
                    </span>
                    <span className="mt-0.5 block text-xs text-slate-500">
                      {active === null
                        ? null
                        : `${t("roomsOnline", {
                            active,
                            capacity: MAX_PARTICIPANTS,
                          })} · `}
                      {t(participantCountKey(locale, room.memberCount), {
                        count: room.memberCount,
                      })}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950">
                    {t("roomJoin")}
                  </span>
                </button>
              );
            })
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
            <label className="min-w-0 flex-1 text-xs text-slate-500">
              {t("roomCreateLabel")}
              <input
                type="text"
                required
                maxLength={ROOM_NAME_MAX_LENGTH}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                }}
                placeholder={t("roomCreatePlaceholder")}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50"
            >
              {t("roomCreateButton")}
            </button>
          </form>
        </section>

        <footer className="mt-auto text-center text-xs text-slate-600">
          {t("footerNote")}
        </footer>
      </main>
    </div>
  );
}
