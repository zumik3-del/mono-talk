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
import { Avatar } from "../components/ui/Avatar";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { Card } from "../components/ui/Card";
import { ResultCard } from "../components/ui/ResultCard";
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
      <div className="min-h-screen bg-surface text-primary">
        <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-4 px-5 py-6">
          <AppHeader me={me} onLogout={onLogout} onNavigate={onNavigate} />
          <Card padding="lg" className="flex flex-col items-start gap-3">
            <p data-testid="call-joining" className="text-sm text-faint">
              {t("callConnecting")}
            </p>
            <Button
              variant="secondary"
              testId="join-back"
              onClick={backToRooms}
            >
              {t("backHome")}
            </Button>
          </Card>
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

/** Call-status tone family; the circle reads the `status-*` token set. */
type StatusTone = "ok" | "warning" | "error" | "info" | "idle";

interface StatusDescriptor {
  readonly key: MessageKey;
  readonly tone: StatusTone;
}

const TONE_CLASSES: Readonly<
  Record<StatusTone, { ring: string; glow: string; text: string }>
> = {
  ok: {
    ring: "border-status-ok",
    glow: "bg-status-ok-wash",
    text: "text-status-ok-fg",
  },
  warning: {
    ring: "border-status-warning",
    glow: "bg-status-warning-wash",
    text: "text-status-warning-fg",
  },
  error: {
    ring: "border-status-error",
    glow: "bg-status-error-wash",
    text: "text-status-error-fg",
  },
  info: {
    ring: "border-status-info",
    glow: "bg-status-info-wash",
    text: "text-status-info-fg",
  },
  idle: {
    ring: "border-status-idle",
    glow: "bg-status-idle-wash",
    text: "text-status-idle-fg",
  },
};

function describeStatus(
  call: CallSnapshot,
  transmit: TransmitSnapshot,
): StatusDescriptor {
  if (call.phase === "connecting" || call.phase === "prejoin") {
    return { key: "callConnecting", tone: "idle" };
  }
  if (call.phase === "reconnecting") {
    return { key: "callReconnecting", tone: "warning" };
  }
  if (call.phase === "reconnectFailed") {
    return { key: "callReconnectFailed", tone: "error" };
  }
  // A microphone failure is spelled out by the error callout below; the
  // circle stays generic so the same title is not rendered twice.
  switch (transmit.state) {
    case "Open":
    case "Hangover":
      return { key: "callTalking", tone: "ok" };
    case "Capped":
      return { key: "callAutoMuted", tone: "warning" };
    case "ManualMuted":
      return { key: "callMuted", tone: "error" };
    case "Suspended":
      return { key: "callSuspended", tone: "warning" };
    case "Error":
      return { key: "callError", tone: "error" };
    case "Armed":
      return { key: "callListening", tone: "info" };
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

/**
 * Text for the polite live region. Only connection phases and explicit
 * mute/error states are announced; the VAD gate's Listening/Talking seesaw is
 * visible in the circle but never spoken. A microphone error is announced by
 * its danger callout instead, so it is omitted here.
 */
function describeAnnouncement(
  call: CallSnapshot,
  transmit: TransmitSnapshot,
): MessageKey | null {
  switch (call.phase) {
    case "prejoin":
    case "connecting":
      return "callConnecting";
    case "reconnecting":
      return "callReconnecting";
    case "reconnectFailed":
      return "callReconnectFailed";
    case "duplicate":
      return "callDuplicate";
    case "removed":
      return "callRemoved";
    case "left":
      return "callLeft";
    case "error":
      return call.errorCode === null
        ? "callError"
        : errorMessageKey(call.errorCode);
    case "connected":
      break;
  }
  if (transmit.error !== null) {
    return null;
  }
  switch (transmit.state) {
    case "ManualMuted":
      return "callMuted";
    case "Suspended":
      return "callSuspended";
    case "Error":
      return "callError";
    case "Armed":
    case "Open":
    case "Hangover":
    case "Capped":
      return null;
  }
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
  // Leaving is intentional: `leavingRef` silences the prompt immediately.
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
  const announcement = describeAnnouncement(call, transmit);

  const terminal =
    call.phase === "duplicate" ||
    call.phase === "removed" ||
    call.phase === "left";
  const failed =
    call.phase === "prejoin" ||
    call.phase === "error" ||
    call.phase === "reconnectFailed";
  const joining = call.phase === "connecting";

  // Leaving and cancelling a pending join are the same action: `leave()` bumps
  // the session generation, which is what cancels an in-flight join (#2842).
  const leave = useCallback((): void => {
    leavingRef.current = true;
    void session.leave().then(onLeave);
  }, [session, onLeave]);

  return (
    <div className="min-h-screen bg-surface text-primary">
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

        <p
          role="status"
          aria-live="polite"
          data-testid="call-status-live"
          className="sr-only"
        >
          {announcement === null ? "" : t(announcement)}
        </p>

        {terminal ? (
          <ResultCard
            tone="neutral"
            title={t(
              call.phase === "duplicate"
                ? "callDuplicate"
                : call.phase === "removed"
                  ? "callRemoved"
                  : "callLeft",
            )}
            hint={
              call.phase === "duplicate"
                ? t("callDuplicateHint")
                : call.phase === "removed"
                  ? t("callRemovedHint")
                  : undefined
            }
            back={{ label: t("backHome"), onClick: onLeave }}
          />
        ) : failed ? (
          <ResultCard
            tone="danger"
            title={t(
              error?.title ??
                (call.phase === "reconnectFailed"
                  ? "callReconnectFailed"
                  : "callError"),
            )}
            hint={
              error?.hint === null || error?.hint === undefined
                ? undefined
                : t(error.hint)
            }
            retry={{
              label: t("retry"),
              onClick: () => {
                void session.retry();
              },
            }}
            back={{ label: t("backHome"), onClick: onBack }}
          />
        ) : joining ? (
          <Card padding="lg" className="flex flex-col items-start gap-3">
            <p data-testid="call-joining" className="text-sm text-faint">
              {t("callConnecting")}
            </p>
            <Button variant="secondary" testId="join-cancel" onClick={leave}>
              {t("backHome")}
            </Button>
          </Card>
        ) : (
          <>
            {call.phase === "reconnecting" ? (
              <Callout tone="warning" testId="reconnect-banner">
                {t("callReconnectBanner", {
                  attempt: Math.max(call.reconnectAttempt, 1),
                  max: call.reconnectMaxAttempts,
                })}
              </Callout>
            ) : null}

            {call.audioBlocked ? (
              <Callout
                tone="info"
                action={
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      void session.startAudio();
                    }}
                  >
                    {t("callEnableAudio")}
                  </Button>
                }
              >
                {t("callAudioBlocked")}
              </Callout>
            ) : null}

            <section className="flex flex-col items-center gap-4 py-4">
              <div
                data-testid="transmit-indicator"
                data-state={transmit.state}
                aria-hidden="true"
                className={`grid h-44 w-44 place-items-center rounded-full border-4 ${tone.ring} ${tone.glow} text-center`}
              >
                <span className={`px-4 text-lg font-semibold ${tone.text}`}>
                  {t(status.key)}
                </span>
              </div>
            </section>

            {error !== null ? (
              <Callout
                tone="danger"
                title={t(error.title)}
                action={
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => {
                        void session.retry();
                      }}
                    >
                      {t("retry")}
                    </Button>
                    <Button size="sm" variant="danger-quiet" onClick={onBack}>
                      {t("backHome")}
                    </Button>
                  </div>
                }
              >
                {error.hint === null ? undefined : t(error.hint)}
              </Callout>
            ) : null}

            <section className="flex gap-2">
              <Button
                variant={transmit.isMuted ? "danger-quiet" : "secondary"}
                className="flex-1"
                testId="mute-button"
                aria-pressed={transmit.isMuted}
                onClick={() => {
                  if (transmit.isMuted) {
                    session.controller.requestUnmute();
                  } else {
                    session.controller.requestMute();
                  }
                }}
              >
                {transmit.isMuted ? t("callUnmute") : t("callMute")}
              </Button>
              <Button
                variant="secondary"
                className="flex-1"
                testId="leave-button"
                onClick={leave}
              >
                {t("callLeave")}
              </Button>
            </section>

            <Card padding="md">
              <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">
                {t("callParticipants")}
              </h3>
              <ul data-testid="participants" className="flex flex-col gap-2">
                {call.participants.map((participant) => {
                  // One derivation for both rows: the manual mute is intent and
                  // wins over the speaking state, which for the local rider is
                  // the gate and for a remote rider the active-speaker set. The
                  // local row reads the live transmit latch, so it never lags
                  // the button by a roster refresh (#2874).
                  const micState = micStateOf(
                    participant.isLocal
                      ? transmit.isMuted
                      : participant.isMutedByUser,
                    participant.isLocal
                      ? transmit.isTransmitting
                      : participant.isSpeaking,
                  );
                  return (
                    <li
                      key={participant.identity}
                      className="flex items-center gap-3 rounded-lg border border-line-faint px-3 py-2"
                    >
                      <Avatar
                        name={participant.name}
                        pictureUrl={participant.pictureUrl}
                        size="md"
                        speaking={micState === "speaking"}
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {participant.name}
                        {participant.isLocal ? (
                          <span className="ml-1 text-xs text-faint">
                            ({t("callYou")})
                          </span>
                        ) : null}
                      </span>
                      <MicIcon state={micState} />
                    </li>
                  );
                })}
              </ul>
            </Card>

            <Callout tone="neutral" role="none" testId="screen-off-warning">
              {t("callScreenOffWarning")}
              {wakeLockSupported ? null : ` ${t("callWakeLockNote")}`}
            </Callout>
          </>
        )}

        <RemoteAudio session={session} />
      </main>
    </div>
  );
}

/** Riders-list mic states: muted is crossed out, silent/speaking share the plain icon. */
type MicState = "muted" | "silent" | "speaking";

/**
 * The single three-state meaning shared by the local and the remote rider rows
 * (#2869). `isMutedByUser` is the rider's decision; the hands-free gate muting
 * the publication is silence, not a mute. A muted rider is never "speaking",
 * so the avatar ring and the crossed icon cannot disagree.
 */
function micStateOf(isMutedByUser: boolean, isSpeaking: boolean): MicState {
  if (isMutedByUser) {
    return "muted";
  }
  return isSpeaking ? "speaking" : "silent";
}

const MIC_TONE_CLASSES: Readonly<Record<MicState, string>> = {
  muted: "text-mic-muted",
  silent: "text-mic-silent",
  speaking: "text-mic-speaking",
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
