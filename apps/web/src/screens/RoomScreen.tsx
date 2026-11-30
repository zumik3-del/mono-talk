import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { MeResponse } from "@mono-talk/shared";
import { AppHeader } from "../components/AppHeader";
import { errorMessageKey, useI18n, type MessageKey } from "../i18n";
import { RemoteAudio } from "../livekit/RemoteAudio";
import { CallSession, type CallSnapshot } from "../livekit/session";
import {
  ScreenWakeLockKeeper,
  isWakeLockSupported,
} from "../livekit/wakeLock";
import type { TransmitSnapshot } from "../transmit/controller";
import { useTransmitSnapshot } from "../transmit/useTransmit";

export interface RoomScreenProps {
  readonly roomId: string;
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
}

/** Joining and in-call are the same route; the call starts on mount. */
export function RoomScreen({
  roomId,
  me,
  onLogout,
  onNavigate,
}: RoomScreenProps) {
  const { t } = useI18n();
  const [session, setSession] = useState<CallSession | null>(null);
  const createdRef = useRef<{
    readonly roomId: string;
    readonly session: CallSession;
  } | null>(null);
  const attachedRef = useRef<CallSession | null>(null);

  useEffect(() => {
    let entry = createdRef.current;
    if (entry === null || entry.roomId !== roomId) {
      const created = new CallSession(roomId, me);
      entry = { roomId, session: created };
      createdRef.current = entry;
      setSession(created);
      // No prejoin: the room-card tap already unlocked the AudioContext; a
      // direct load arms a one-time gesture listener in the controller.
      void created.join();
    } else {
      setSession(entry.session);
    }
    const target = entry.session;
    attachedRef.current = target;
    return () => {
      if (attachedRef.current === target) {
        attachedRef.current = null;
      }
      // StrictMode runs setup -> cleanup -> setup on mount. Only dispose when
      // the session is really gone, not during that simulated unmount.
      setTimeout(() => {
        if (attachedRef.current !== target) {
          void target.dispose();
        }
      }, 0);
    };
  }, [roomId, me]);

  const backToRooms = useCallback((): void => {
    onNavigate("/rooms");
  }, [onNavigate]);

  if (session === null) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100">
        <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-5 py-8">
          <AppHeader me={me} onLogout={onLogout} onNavigate={onNavigate} />
          <p
            data-testid="call-joining"
            className="text-sm text-slate-500"
          >
            {t("callConnecting")}
          </p>
        </main>
      </div>
    );
  }

  return (
    <InCall
      session={session}
      me={me}
      onLogout={onLogout}
      onNavigate={onNavigate}
      onLeave={backToRooms}
      onBack={backToRooms}
    />
  );
}

interface StatusDescriptor {
  readonly key: MessageKey;
  readonly tone: "emerald" | "amber" | "rose" | "sky" | "slate";
}

const TONE_CLASSES: Readonly<
  Record<StatusDescriptor["tone"], { ring: string; glow: string; text: string }>
> = {
  emerald: {
    ring: "border-emerald-400",
    glow: "bg-emerald-500/15",
    text: "text-emerald-300",
  },
  amber: {
    ring: "border-amber-400",
    glow: "bg-amber-500/15",
    text: "text-amber-300",
  },
  rose: {
    ring: "border-rose-400",
    glow: "bg-rose-500/15",
    text: "text-rose-300",
  },
  sky: {
    ring: "border-sky-400",
    glow: "bg-sky-500/15",
    text: "text-sky-300",
  },
  slate: {
    ring: "border-slate-600",
    glow: "bg-slate-700/30",
    text: "text-slate-300",
  },
};

function describeStatus(
  call: CallSnapshot,
  transmit: TransmitSnapshot,
): StatusDescriptor {
  if (call.phase === "connecting" || call.phase === "prejoin") {
    return { key: "callConnecting", tone: "slate" };
  }
  if (call.phase === "reconnecting") {
    return { key: "callReconnecting", tone: "amber" };
  }
  if (call.phase === "reconnectFailed") {
    return { key: "callReconnectFailed", tone: "rose" };
  }
  if (transmit.error === "permission") {
    return { key: "callPermissionTitle", tone: "rose" };
  }
  if (transmit.error === "device") {
    return { key: "callDeviceTitle", tone: "rose" };
  }
  if (transmit.error === "unsupported") {
    return { key: "callUnsupportedTitle", tone: "rose" };
  }
  switch (transmit.state) {
    case "Open":
    case "Hangover":
      return { key: "callTalking", tone: "emerald" };
    case "Capped":
      return { key: "callAutoMuted", tone: "amber" };
    case "ManualMuted":
      return { key: "callMuted", tone: "rose" };
    case "Suspended":
      return { key: "callSuspended", tone: "amber" };
    case "Error":
      return { key: "callError", tone: "rose" };
    case "Armed":
      return { key: "callListening", tone: "sky" };
  }
}

function describeError(
  call: CallSnapshot,
  transmit: TransmitSnapshot,
): { title: MessageKey; hint: MessageKey | null } | null {
  if (transmit.error === "permission") {
    return { title: "callPermissionTitle", hint: "callPermissionHint" };
  }
  if (transmit.error === "device") {
    return { title: "callDeviceTitle", hint: "callDeviceHint" };
  }
  if (transmit.error === "unsupported") {
    return { title: "callUnsupportedTitle", hint: "callUnsupportedHint" };
  }
  if (call.errorCode !== null) {
    return { title: errorMessageKey(call.errorCode), hint: null };
  }
  return null;
}

/** Root class that applies `overscroll-behavior-y: contain` (index.css). */
const IN_CALL_OVERSCROLL_CLASS = "call-overscroll";

/** A call that must not be ended by an accidental reload. */
function isActiveCallPhase(phase: CallSnapshot["phase"]): boolean {
  return phase === "connected" || phase === "reconnecting";
}

function InCall({
  session,
  me,
  onLogout,
  onNavigate,
  onLeave,
  onBack,
}: {
  readonly session: CallSession;
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
  readonly onLeave: () => void;
  readonly onBack: () => void;
}) {
  const { t } = useI18n();
  const call = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const transmit = useTransmitSnapshot(session.controller);
  const [wakeLockSupported] = useState(isWakeLockSupported);
  const leavingRef = useRef(false);

  useEffect(() => {
    const keeper = new ScreenWakeLockKeeper();
    keeper.start();
    return () => {
      void keeper.stop();
    };
  }, []);

  // A pull-down on the in-call screen must not reload the page: it would drop
  // the WebRTC session. The rooms list keeps normal pull-to-refresh.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const root = document.documentElement;
    const body = document.body;
    root.classList.add(IN_CALL_OVERSCROLL_CLASS);
    body.classList.add(IN_CALL_OVERSCROLL_CLASS);
    return () => {
      root.classList.remove(IN_CALL_OVERSCROLL_CLASS);
      body.classList.remove(IN_CALL_OVERSCROLL_CLASS);
    };
  }, []);

  const callActive = isActiveCallPhase(call.phase);

  // A reload cannot preserve a browser call, so ask before an accidental one.
  // Leave is intentional: `leavingRef` silences the prompt immediately.
  useEffect(() => {
    if (!callActive || typeof window === "undefined") {
      return;
    }
    const guard = (event: BeforeUnloadEvent): void => {
      if (leavingRef.current) {
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
    };
  }, [callActive]);

  const status = useMemo(
    () => describeStatus(call, transmit),
    [call, transmit],
  );
  const tone = TONE_CLASSES[status.tone];
  const error = describeError(call, transmit);

  const terminal =
    call.phase === "duplicate" ||
    call.phase === "removed" ||
    call.phase === "left";
  const failed =
    call.phase === "prejoin" ||
    call.phase === "error" ||
    call.phase === "reconnectFailed";

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-4 px-5 py-6">
        <AppHeader
          me={me}
          onLogout={onLogout}
          onNavigate={onNavigate}
          compact
        />

        <div className="flex w-full justify-center">
          <h2 className="min-w-0 truncate text-lg font-semibold">
            {call.roomName ?? ""}
          </h2>
        </div>

        {terminal ? (
          <TerminalCard
            title={
              call.phase === "duplicate"
                ? "callDuplicate"
                : call.phase === "removed"
                  ? "callRemoved"
                  : "callLeft"
            }
            hint={
              call.phase === "duplicate"
                ? "callDuplicateHint"
                : call.phase === "removed"
                  ? "callRemovedHint"
                  : null
            }
            onBack={onLeave}
          />
        ) : failed ? (
          <ErrorCard
            title={
              error?.title ??
              (call.phase === "reconnectFailed"
                ? "callReconnectFailed"
                : "callError")
            }
            hint={error?.hint ?? null}
            onRetry={() => {
              void session.retry();
            }}
            onBack={onBack}
          />
        ) : (
          <>
            {call.phase === "reconnecting" ? (
              <p
                data-testid="reconnect-banner"
                className="rounded-lg border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-300"
              >
                {t("callReconnectBanner", {
                  attempt: Math.max(call.reconnectAttempt, 1),
                  max: call.reconnectMaxAttempts,
                })}
              </p>
            ) : null}

            {call.audioBlocked ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-sky-800 bg-sky-950/40 px-3 py-2 text-sm text-sky-300">
                <span>{t("callAudioBlocked")}</span>
                <button
                  type="button"
                  onClick={() => {
                    void session.room.startAudio();
                  }}
                  className="rounded-md border border-sky-700 px-2 py-1 text-xs"
                >
                  {t("callEnableAudio")}
                </button>
              </div>
            ) : null}

            <section className="flex flex-col items-center gap-4 py-4">
              <div
                data-testid="transmit-indicator"
                data-state={transmit.state}
                role="status"
                aria-live="polite"
                className={`grid h-44 w-44 place-items-center rounded-full border-4 ${tone.ring} ${tone.glow} text-center`}
              >
                <span className={`px-4 text-lg font-semibold ${tone.text}`}>
                  {t(status.key)}
                </span>
              </div>
            </section>

            {error !== null ? (
              <ErrorCard
                title={error.title}
                hint={error.hint}
                onRetry={() => {
                  void session.retry();
                }}
                onBack={onBack}
              />
            ) : null}

            <section className="flex gap-2">
              <button
                type="button"
                data-testid="mute-button"
                aria-pressed={transmit.isMuted}
                onClick={() => {
                  if (transmit.isMuted) {
                    session.controller.requestUnmute();
                  } else {
                    session.controller.requestMute();
                  }
                }}
                className={`flex-1 rounded-xl border px-4 py-3 text-sm font-semibold ${
                  transmit.isMuted
                    ? "border-rose-500 bg-rose-500/20 text-rose-200"
                    : "border-slate-700 bg-slate-900 text-slate-200"
                }`}
              >
                {transmit.isMuted ? t("callUnmute") : t("callMute")}
              </button>
              <button
                type="button"
                data-testid="leave-button"
                onClick={() => {
                  // Leaving is intentional: silence the reload guard before
                  // the async teardown finishes.
                  leavingRef.current = true;
                  void session.leave().then(onLeave);
                }}
                className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-sm font-semibold text-slate-200"
              >
                {t("callLeave")}
              </button>
            </section>

            <section className="rounded-2xl border border-slate-800 p-4">
              <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-400">
                {t("callParticipants")}
              </h3>
              <ul data-testid="participants" className="flex flex-col gap-2">
                {call.participants.map((participant) => {
                  const micState: MicState = participant.isLocal
                    ? transmit.isMuted
                      ? "muted"
                      : transmit.isTransmitting
                        ? "speaking"
                        : "silent"
                    : participant.microphoneEnabled
                      ? participant.isSpeaking
                        ? "speaking"
                        : "silent"
                      : "muted";
                  return (
                    <li
                      key={participant.identity}
                      className="flex items-center gap-3 rounded-lg border border-slate-800 px-3 py-2"
                    >
                      <Avatar
                        name={participant.name}
                        pictureUrl={participant.pictureUrl}
                        speaking={
                          participant.isLocal
                            ? transmit.isTransmitting
                            : participant.isSpeaking
                        }
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {participant.name}
                        {participant.isLocal ? (
                          <span className="ml-1 text-xs text-slate-500">
                            ({t("callYou")})
                          </span>
                        ) : null}
                      </span>
                      <MicIcon state={micState} />
                    </li>
                  );
                })}
              </ul>
            </section>

            <p
              data-testid="screen-off-warning"
              className="rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2 text-xs text-slate-400"
            >
              {t("callScreenOffWarning")}
              {wakeLockSupported ? null : ` ${t("callWakeLockNote")}`}
            </p>
          </>
        )}

        <RemoteAudio room={session.room} />
      </main>
    </div>
  );
}

function TerminalCard({
  title,
  hint,
  onBack,
}: {
  readonly title: MessageKey;
  readonly hint: MessageKey | null;
  readonly onBack: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
      <h3 className="text-lg font-semibold">{t(title)}</h3>
      {hint !== null ? (
        <p className="mt-2 text-sm text-slate-400">{t(hint)}</p>
      ) : null}
      <button
        type="button"
        onClick={onBack}
        className="mt-4 rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200"
      >
        {t("backHome")}
      </button>
    </section>
  );
}

function ErrorCard({
  title,
  hint,
  onRetry,
  onBack,
}: {
  readonly title: MessageKey;
  readonly hint: MessageKey | null;
  readonly onRetry: () => void;
  readonly onBack: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="rounded-2xl border border-rose-900 bg-rose-950/30 p-6">
      <h3 className="text-lg font-semibold text-rose-200">{t(title)}</h3>
      {hint !== null ? (
        <p className="mt-2 text-sm text-rose-300/80">{t(hint)}</p>
      ) : null}
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          onClick={onRetry}
          className="rounded-lg bg-rose-500 px-3 py-2 text-sm font-semibold text-slate-950"
        >
          {t("retry")}
        </button>
        <button
          type="button"
          onClick={onBack}
          className="rounded-lg border border-rose-800 px-3 py-2 text-sm text-rose-200"
        >
          {t("backHome")}
        </button>
      </div>
    </section>
  );
}

function Avatar({
  name,
  pictureUrl,
  speaking = false,
}: {
  readonly name: string;
  readonly pictureUrl: string | null;
  readonly speaking?: boolean;
}) {
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className={`grid h-9 w-9 shrink-0 place-items-center rounded-full border-2 bg-slate-800 text-sm font-semibold ${
        speaking
          ? "border-emerald-400 text-emerald-200"
          : "border-slate-700 text-slate-300"
      }`}
    >
      {pictureUrl !== null ? (
        <img
          src={pictureUrl}
          alt=""
          className="h-full w-full rounded-full object-cover"
          referrerPolicy="no-referrer"
        />
      ) : (
        initial
      )}
    </span>
  );
}

/** Riders-list mic states: muted is crossed out, silent/speaking share the plain icon. */
type MicState = "muted" | "silent" | "speaking";

const MIC_TONE_CLASSES: Readonly<Record<MicState, string>> = {
  muted: "text-rose-400",
  silent: "text-slate-500",
  speaking: "text-emerald-400",
};

function MicIcon({ state }: { readonly state: MicState }) {
  const { t } = useI18n();
  const muted = state === "muted";
  return (
    <span
      role="img"
      aria-label={muted ? t("micOff") : t("micOn")}
      className={`shrink-0 ${MIC_TONE_CLASSES[state]}`}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="h-4 w-4"
      >
        {muted ? (
          <>
            <line x1="2" y1="2" x2="22" y2="22" />
            <path d="M9 9v2a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6" />
            <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
            <line x1="12" y1="19" x2="12" y2="22" />
            <line x1="8" y1="23" x2="16" y2="23" />
          </>
        ) : (
          <>
            <rect x="9" y="2" width="6" height="12" rx="3" />
            <path d="M5 11a7 7 0 0 0 14 0" />
            <line x1="12" y1="18" x2="12" y2="22" />
          </>
        )}
      </svg>
    </span>
  );
}
