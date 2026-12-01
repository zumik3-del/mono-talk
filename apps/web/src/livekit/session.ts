import {
  AudioPresets,
  ConnectionState,
  DisconnectReason,
  Room,
  RoomEvent,
  LocalAudioTrack,
  Track,
  TrackEvent,
  type Participant as LiveKitParticipant,
  type RemoteTrack,
  type RoomConnectOptions,
  type TrackPublishOptions,
} from "livekit-client";
import type { ErrorCode, JoinResponse, MeResponse } from "@mono-talk/shared";
import {
  ApiRequestError,
  authFailureCode,
  isAuthFailure,
} from "../api/client";
import { joinRoom, leaveRoom } from "../api/rooms";
import {
  readJoinMuted,
  readVadThresholds,
} from "../settings/deviceSettings";
import { TransmitController } from "../transmit/controller";
import { OPUS_MAX_BITRATE, TOKEN_REFRESH_LEAD_MS } from "../transmit/constants";
import { reconnectDelay, RECONNECT_MAX_ATTEMPTS } from "./reconnect";

/**
 * One hands-free call (design §8.3, §8.5, §8.7, §9).
 *
 * Owns the LiveKit `Room`, the single published-muted mic track, the transmit
 * controller and the reconnect loop. React subscribes to the snapshot; it
 * never drives media directly.
 */

export type CallPhase =
  | "prejoin"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "reconnectFailed"
  | "duplicate"
  | "removed"
  | "error"
  | "left";

export interface ParticipantView {
  readonly identity: string;
  readonly name: string;
  readonly pictureUrl: string | null;
  readonly isSpeaking: boolean;
  readonly isLocal: boolean;
  /**
   * The rider pressed Mute. Intent, never the published track's mute state: the
   * hands-free gate mutes the publication after every pause (#2869).
   */
  readonly isMutedByUser: boolean;
}

export interface CallSnapshot {
  readonly phase: CallPhase;
  /** From the join response; null until the first response arrives. */
  readonly roomName: string | null;
  readonly participants: readonly ParticipantView[];
  readonly reconnectAttempt: number;
  readonly reconnectMaxAttempts: number;
  readonly errorCode: ErrorCode | null;
  readonly audioBlocked: boolean;
}

export interface CallSessionDependencies {
  readonly joinRoom: (roomId: string) => Promise<JoinResponse>;
  readonly leaveRoom: (roomId: string) => Promise<void>;
  readonly random?: () => number;
}

const CAPTURE_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: { ideal: 1 },
  sampleRate: { ideal: 48_000 },
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  // `latency` is a capture constraint in the WebRTC spec but is missing from
  // this TypeScript DOM lib version.
  ...({ latency: { ideal: 0.01 } } as MediaTrackConstraints),
};

const PUBLISH_OPTIONS: TrackPublishOptions = {
  source: Track.Source.Microphone,
  audioPreset: { ...AudioPresets.speech, maxBitrate: OPUS_MAX_BITRATE },
  dtx: true,
  red: true,
  forceStereo: false,
  simulcast: false,
};

const CONNECT_OPTIONS: RoomConnectOptions = {
  autoSubscribe: true,
};

/**
 * Participant attribute carrying the manual-mute intent (#2869). The published
 * track is muted by the hands-free gate after every pause, so a remote rider's
 * publication cannot distinguish "silent" from "pressed Mute"; the intent
 * travels out of band instead.
 */
const MIC_ATTRIBUTE = "mic";
type MicIntent = "muted" | "on";

/**
 * Backoff for a rejected mic-intent write (#2874): 1 s, 2 s, 4 s, then give up
 * until the next latch change or forced publish. The attribute is only a view
 * for other riders, so the retries are bounded and never touch the call.
 */
const MIC_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

type Listener = () => void;

function defaultDependencies(): CallSessionDependencies {
  return { joinRoom, leaveRoom };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parsePicture(metadata: string | undefined): string | null {
  if (metadata === undefined) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const pictureUrl = (parsed as { pictureUrl?: unknown }).pictureUrl;
    return typeof pictureUrl === "string" ? pictureUrl : null;
  } catch {
    return null;
  }
}

function isPermissionError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "NotAllowedError" || error.name === "SecurityError")
  );
}

export class CallSession {
  readonly controller: TransmitController;
  readonly room: Room;

  private readonly roomId: string;
  private readonly me: MeResponse;
  private readonly deps: CallSessionDependencies;
  private readonly listeners = new Set<Listener>();

  private micTrack: LocalAudioTrack | null = null;
  private rawStream: MediaStream | null = null;
  /** Latest teardown; a Retry must never publish over a pending unpublish. */
  private micTeardown: Promise<void> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Fresh JWT kept for the next reconnect (design §8.7). */
  private token: string | null = null;
  private url: string | null = null;
  private tokenExpiresAt = 0;

  private leaving = false;
  private joining = false;
  /**
   * Bumped by `leave()`, `dispose()` and an auth failure. Every in-flight
   * continuation captures it before its first await and bails out once it no
   * longer matches, so a late `join()`/reconnect can never publish a track,
   * reset the controller's stopped flag or flip the phase back to connected.
   */
  private generation = 0;
  /** A 401/403 stopped the call; it must not reconnect until an explicit retry. */
  private authFailed = false;
  /** The join-muted preference is applied once per call (see `applyJoinMute`). */
  private joinMuteApplied = false;
  private reconnecting = false;
  private reconnectAttempt = 0;
  private snapshot: CallSnapshot;
  private phase: CallPhase = "prejoin";
  private errorCode: ErrorCode | null = null;
  private roomName: string | null = null;
  /**
   * The manual-mute intent the rider wants on the wire. Written by
   * `publishMicIntent` and read by the single writer in `flushMicIntent`; a
   * newer value replaces an older one that is still in flight (#2874).
   */
  private wantedMicIntent: MicIntent | null = null;
  /**
   * The last intent the wire acknowledged. Recorded only after `setAttributes`
   * settles, so a rejected write can never freeze the room's view (#2874).
   */
  private publishedMicIntent: MicIntent | null = null;
  /** A write is owed: the wired intent lags the wanted one, or a forced
   * republish has not landed yet. */
  private micPublishQueued = false;
  /** At most one `setAttributes` runs at a time (#2874). */
  private micPublishInFlight = false;
  /** A forced republish arrived while a write was in flight and must be
   * flushed once it settles, even if that write lands on the same value. */
  private micForcePending = false;
  /** Spent retries for the current intent; reset by every fresh intent/force. */
  private micRetryAttempt = 0;
  private micRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * True while a reconnect restores the latch. That path publishes the restored
   * intent itself, so the controller notification must not send the same value
   * first (#2872).
   */
  private restoringLatch = false;
  private readonly unsubscribeTransmit: () => void;

  constructor(roomId: string, me: MeResponse, deps: CallSessionDependencies = defaultDependencies()) {
    this.roomId = roomId;
    this.me = me;
    this.deps = deps;
    // Device settings are read once per call: joining again (room tap, direct
    // load or reload) creates a fresh session, so a change made in the profile
    // dialog applies at the next join, never to the call in progress.
    const vad = readVadThresholds();
    this.controller = new TransmitController({
      vadOpenThresholdDbfs: vad.openThresholdDbfs,
      vadCloseThresholdDbfs: vad.closeThresholdDbfs,
    });
    this.snapshot = {
      phase: "prejoin",
      roomName: null,
      participants: [],
      reconnectAttempt: 0,
      reconnectMaxAttempts: RECONNECT_MAX_ATTEMPTS,
      errorCode: null,
      audioBlocked: false,
    };

    this.room = new Room({
      adaptiveStream: false,
      dynacast: false,
      stopLocalTrackOnUnpublish: true,
      disconnectOnPageLeave: true,
      audioCaptureDefaults: CAPTURE_CONSTRAINTS,
      publishDefaults: {
        audioPreset: { ...AudioPresets.speech, maxBitrate: OPUS_MAX_BITRATE },
        dtx: true,
        red: true,
        forceStereo: false,
        simulcast: false,
      },
    });

    // The mute latch is the only signal that reaches other riders as intent;
    // the gate's open/close never touches the attribute (#2869).
    this.unsubscribeTransmit = this.controller.subscribe(
      this.onTransmitChanged,
    );
    this.bindRoomEvents();
  }

  getSnapshot = (): CallSnapshot => this.snapshot;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Mounts every subscribed remote audio track into `container` and follows
   * later subscriptions. Returns a detach that drops the listeners and the
   * elements it created.
   *
   * Kept on the session so screens never reach for the LiveKit room directly
   * (architecture review M6).
   */
  attachRemoteAudio(container: HTMLElement): () => void {
    const attach = (track: RemoteTrack): void => {
      if (track.kind !== Track.Kind.Audio) {
        return;
      }
      const element = track.attach();
      element.autoplay = true;
      element.setAttribute("playsinline", "true");
      container.appendChild(element);
    };
    const detach = (track: RemoteTrack): void => {
      for (const element of track.detach()) {
        element.remove();
      }
    };

    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.track !== undefined) {
          attach(publication.track as RemoteTrack);
        }
      }
    }

    this.room.on(RoomEvent.TrackSubscribed, attach);
    this.room.on(RoomEvent.TrackUnsubscribed, detach);

    return () => {
      this.room.off(RoomEvent.TrackSubscribed, attach);
      this.room.off(RoomEvent.TrackUnsubscribed, detach);
      container.replaceChildren();
    };
  }

  /** Resumes room playback after the browser blocked autoplay. */
  startAudio(): Promise<void> {
    return this.room.startAudio();
  }

  /**
   * Joins the room. The first call must come from the Join click: `startAudio`
   * runs synchronously before the first `await` so Android Chrome unlocks
   * playback (design §8.5).
   */
  async join(): Promise<void> {
    if (this.joining || this.phase === "connected") {
      return;
    }
    this.joining = true;
    this.leaving = false;
    this.authFailed = false;
    this.errorCode = null;
    const generation = this.generation;
    this.setPhase("connecting");
    void this.room.startAudio();
    this.controller.prepare();

    try {
      const response = await this.deps.joinRoom(this.roomId);
      if (!this.isCurrent(generation)) {
        return;
      }
      this.applyJoinResponse(response);
      await this.room.connect(response.url, response.token, CONNECT_OPTIONS);
      if (!this.isCurrent(generation)) {
        await this.releaseCancelledJoin();
        return;
      }
      await this.publishMutedMic(generation);
      if (!this.isCurrent(generation)) {
        await this.releaseCancelledJoin();
        return;
      }
      this.controller.notifyTrackAcquired();
      this.applyJoinMute();
      // The attribute is set after connect and before the in-call UI: a rider
      // who joins muted is red for everyone else from the first roster frame.
      this.publishMicIntent(true);
      this.setPhase("connected");
    } catch (error) {
      if (!this.isCurrent(generation)) {
        return;
      }
      this.handleJoinError(error);
    } finally {
      this.joining = false;
    }
  }

  /** Retries after a permission/device error or an exhausted reconnect. */
  async retry(): Promise<void> {
    // An explicit Retry is the only thing that clears an auth stop.
    this.authFailed = false;
    if (this.room.state === ConnectionState.Connected) {
      const generation = this.generation;
      try {
        await this.publishMutedMic(generation);
        if (!this.isCurrent(generation)) {
          return;
        }
        this.controller.notifyTrackAcquired();
        this.applyJoinMute();
        this.publishMicIntent(true);
        this.errorCode = null;
        this.setPhase("connected");
      } catch (error) {
        if (!this.isCurrent(generation)) {
          return;
        }
        this.handleJoinError(error);
      }
      return;
    }
    if (this.phase === "reconnectFailed") {
      this.reconnectAttempt = 0;
      await this.reconnectLoop();
      return;
    }
    await this.join();
  }

  /** Leaves the call and records the roster update (best effort). */
  async leave(): Promise<void> {
    this.generation += 1;
    this.leaving = true;
    this.unsubscribeTransmit();
    this.reconnectAttempt = 0;
    this.clearRefreshTimer();
    // The generation check cannot cancel a timer: clear it so no attribute
    // write fires after the rider left (#2874).
    this.clearMicRetryTimer();
    await this.teardownMic();
    await this.controller.stop();
    try {
      await this.room.disconnect();
    } catch {
      // The socket may already be gone.
    }
    try {
      await this.deps.leaveRoom(this.roomId);
    } catch {
      // Leaving is a UX action; a failed roster write must not trap the rider.
    }
    this.setPhase("left");
  }

  /** Releases resources without calling the leave endpoint (unmount). */
  async dispose(): Promise<void> {
    this.generation += 1;
    this.leaving = true;
    this.unsubscribeTransmit();
    this.clearRefreshTimer();
    // A timer is not covered by the generation check: drop it so no write
    // fires after unmount (#2874).
    this.clearMicRetryTimer();
    await this.teardownMic();
    await this.controller.stop();
    try {
      await this.room.dispose();
    } catch {
      // Already gone.
    }
  }

  private bindRoomEvents(): void {
    this.room
      .on(RoomEvent.Connected, () => {
        if (this.leaving || this.authFailed) {
          return;
        }
        void this.room.startAudio();
        // `join()` and the reconnect loop publish the mic first and then set
        // the phase, so the in-call UI never appears without a live track.
      })
      .on(RoomEvent.Reconnecting, () => {
        if (this.leaving || this.authFailed) {
          return;
        }
        // A pending intent retry must not fire during the outage; the
        // reconnect force-publishes the restored latch instead (#2874).
        this.clearMicRetryTimer();
        this.controller.notifyDisconnected();
        this.setPhase("reconnecting");
      })
      .on(RoomEvent.SignalReconnecting, () => {
        // Signal-only drop: media keeps flowing over the same peer connection,
        // so the gate and the in-call UI are left alone. The SDK resolves this
        // with RoomEvent.Reconnected; a media failure additionally emits
        // RoomEvent.Reconnecting, which is the event that suspends the gate.
        console.debug("signalling connection lost, media unaffected");
      })
      .on(RoomEvent.Reconnected, () => {
        if (this.leaving || this.authFailed) {
          return;
        }
        this.reconnectAttempt = 0;
        // Restores the pre-reconnect latch and always republishes the intent:
        // the SDK may have restarted the connection as a brand-new join, whose
        // token carries no attributes (#2872).
        this.republishAfterReconnect();
        this.setPhase("connected");
      })
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        void this.handleDisconnected(reason);
      })
      .on(RoomEvent.ParticipantConnected, () => {
        this.refreshParticipants();
      })
      .on(RoomEvent.ParticipantDisconnected, () => {
        this.refreshParticipants();
      })
      .on(RoomEvent.ActiveSpeakersChanged, () => {
        this.refreshParticipants();
      })
      .on(RoomEvent.ParticipantAttributesChanged, () => {
        // The manual-mute intent arrives out of band; the publication's mute
        // state is the hands-free gate, not a rider's decision (#2869).
        this.refreshParticipants();
      })
      .on(RoomEvent.TrackMuted, () => {
        this.refreshParticipants();
      })
      .on(RoomEvent.TrackUnmuted, () => {
        this.refreshParticipants();
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        this.emit();
      })
      .on(RoomEvent.MediaDevicesError, () => {
        this.controller.notifyDeviceLost();
      });
  }

  private async handleDisconnected(reason?: DisconnectReason): Promise<void> {
    if (this.leaving || this.authFailed) {
      return;
    }
    const generation = this.generation;
    this.controller.notifyDisconnected();
    this.clearRefreshTimer();
    this.clearMicRetryTimer();

    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      await this.teardownMic();
      if (!this.isCurrent(generation)) {
        return;
      }
      await this.controller.stop();
      if (!this.isCurrent(generation)) {
        return;
      }
      this.setPhase("duplicate");
      return;
    }
    if (
      reason === DisconnectReason.PARTICIPANT_REMOVED ||
      reason === DisconnectReason.ROOM_DELETED
    ) {
      await this.teardownMic();
      if (!this.isCurrent(generation)) {
        return;
      }
      await this.controller.stop();
      if (!this.isCurrent(generation)) {
        return;
      }
      this.setPhase("removed");
      return;
    }
    await this.reconnectLoop();
  }

  private async reconnectLoop(): Promise<void> {
    if (this.reconnecting || this.leaving || this.authFailed) {
      return;
    }
    this.reconnecting = true;
    const generation = this.generation;
    try {
      for (let attempt = 0; attempt < RECONNECT_MAX_ATTEMPTS; attempt += 1) {
        if (!this.isCurrent(generation)) {
          return;
        }
        this.reconnectAttempt = attempt + 1;
        this.setPhase("reconnecting");
        await delay(reconnectDelay(attempt, this.deps.random));
        if (!this.isCurrent(generation)) {
          return;
        }
        try {
          try {
            const response = await this.deps.joinRoom(this.roomId);
            if (!this.isCurrent(generation)) {
              return;
            }
            this.applyJoinResponse(response);
          } catch (error) {
            if (!this.isCurrent(generation)) {
              return;
            }
            // A revoked session is not a network blip: stop immediately and
            // show the error with Retry/Back instead of reconnecting for
            // minutes.
            if (isAuthFailure(error)) {
              await this.handleAuthFailure(error);
              return;
            }
            if (
              error instanceof ApiRequestError &&
              (error.code === "ROOM_FULL" || error.code === "ROOM_CLOSED")
            ) {
              this.errorCode = error.code;
              continue;
            }
            // The last proactively refreshed JWT is still valid; use it
            // instead of failing the whole attempt.
            if (
              this.token === null ||
              this.url === null ||
              Date.now() >= this.tokenExpiresAt - 60_000
            ) {
              continue;
            }
          }
          if (!this.isCurrent(generation)) {
            return;
          }
          if (this.token === null || this.url === null) {
            continue;
          }
          await this.room.connect(this.url, this.token, CONNECT_OPTIONS);
          if (!this.isCurrent(generation)) {
            await this.releaseCancelledJoin();
            return;
          }
          await this.publishMutedMic(generation);
          if (!this.isCurrent(generation)) {
            await this.releaseCancelledJoin();
            return;
          }
          this.reconnectAttempt = 0;
          this.errorCode = null;
          // Restores the pre-reconnect latch and republishes it; never opens
          // the mic on its own.
          this.republishAfterReconnect();
          this.setPhase("connected");
          return;
        } catch (error) {
          if (!this.isCurrent(generation)) {
            return;
          }
          console.error("reconnect attempt failed", error);
        }
      }
      if (!this.isCurrent(generation)) {
        return;
      }
      this.setPhase("reconnectFailed");
    } finally {
      this.reconnecting = false;
    }
  }

  /** True while the generation captured before an await is still current. */
  private isCurrent(generation: number): boolean {
    return this.generation === generation;
  }

  /**
   * Cleans up after a join/reconnect continuation that lost the race with
   * leave/dispose: release any capture it managed to create and make sure the
   * socket cannot stay (or come back) up.
   */
  private async releaseCancelledJoin(): Promise<void> {
    await this.teardownMic();
    await this.controller.stop();
    try {
      await this.room.disconnect();
    } catch {
      // The socket may already be gone, or the room already disposed.
    }
  }

  /**
   * A 401/403 from the API means the session cookie is gone or revoked.
   *
   * Stop reconnecting, release the microphone (a revoked rider must not keep
   * transmitting) and land in the existing error phase, whose card offers the
   * Retry and Back actions. The generation bump cancels every in-flight
   * join/reconnect continuation.
   */
  private async handleAuthFailure(error: ApiRequestError): Promise<void> {
    this.authFailed = true;
    this.errorCode = authFailureCode(error);
    this.reconnectAttempt = 0;
    this.clearRefreshTimer();
    // The session is stopped; an explicit Retry force-publishes instead of a
    // stale timer writing to a revoked connection.
    this.clearMicRetryTimer();
    this.generation += 1;
    const generation = this.generation;
    await this.teardownMic();
    if (!this.isCurrent(generation)) {
      return;
    }
    await this.controller.stop();
    if (!this.isCurrent(generation)) {
      return;
    }
    try {
      await this.room.disconnect();
    } catch {
      // The socket may already be gone.
    }
    if (!this.isCurrent(generation)) {
      return;
    }
    this.setPhase("error");
  }

  /**
   * "Join with the microphone muted": sets the manual latch before the in-call
   * UI appears. The track is already published muted, so this only moves the
   * gate to `ManualMuted`; the status, the button and the local rider row
   * follow it.
   *
   * An in-call retry resumes the call without re-applying the join preference,
   * unless the first publish never happened (a permission error on the first
   * join leaves the room connected with no track, so Retry's publish is the
   * first success and must still honour the preference). The flag records the
   * decision even when the preference is off, so a later retry neither re-reads
   * nor toggles the latch, and a rider who already unmuted stays unmuted.
   */
  private applyJoinMute(): void {
    if (this.joinMuteApplied) {
      return;
    }
    this.joinMuteApplied = true;
    if (readJoinMuted()) {
      this.controller.requestMute();
    }
  }

  private async publishMutedMic(generation: number): Promise<void> {
    await this.teardownMic();
    if (!this.isCurrent(generation)) {
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: CAPTURE_CONSTRAINTS,
      });
    } catch (error) {
      if (isPermissionError(error)) {
        this.controller.notifyPermissionDenied();
      } else {
        this.controller.notifyDeviceLost();
      }
      throw error;
    }
    if (!this.isCurrent(generation)) {
      // Leave/dispose/unmount won the race while the permission prompt was up:
      // release the capture instead of publishing an ownerless track.
      for (const mediaTrack of stream.getTracks()) {
        mediaTrack.stop();
      }
      return;
    }

    const rawTrack = stream.getAudioTracks()[0];
    if (rawTrack === undefined) {
      this.controller.notifyDeviceLost();
      throw new Error("microphone capture returned no audio track");
    }
    this.rawStream = stream;

    // `micTrack` is only set once the publication exists, so a teardown that
    // races the publish owns exactly one thing: the raw capture and the
    // controller nodes. The stale branch below removes the publication it could
    // not see.
    let track: LocalAudioTrack | null = null;
    try {
      // The VAD analyses the raw capture; the published track comes from a
      // separate Web Audio branch, so muting the publication (which disables
      // its track) does not starve the detector. `start()` clears the
      // controller's stopped flag, so it must not run after a leave.
      const publishMediaTrack = await this.controller.start(rawTrack);
      if (!this.isCurrent(generation)) {
        await this.teardownMic();
        return;
      }
      if (publishMediaTrack === null) {
        throw new Error("could not build the publish track");
      }

      track = new LocalAudioTrack(
        publishMediaTrack,
        CAPTURE_CONSTRAINTS,
        true,
      );
      // Published muted: permission is requested once, in the join gesture and
      // the gate is armed with zero capture latency (design §8.4).
      await track.mute();
      if (!this.isCurrent(generation)) {
        track.stop();
        await this.teardownMic();
        return;
      }
      track.on(TrackEvent.Muted, this.onTrackMuted);
      track.on(TrackEvent.Unmuted, this.onTrackUnmuted);
      rawTrack.addEventListener("ended", this.onTrackEnded);

      await this.room.localParticipant.publishTrack(track, PUBLISH_OPTIONS);
      if (!this.isCurrent(generation)) {
        // leave/dispose ran while the publish was in flight, before the
        // publication existed, so its teardown could not unpublish it. Do it
        // here, once: a stale publish never leaves a TrackPublication behind.
        track.off(TrackEvent.Muted, this.onTrackMuted);
        track.off(TrackEvent.Unmuted, this.onTrackUnmuted);
        rawTrack.removeEventListener("ended", this.onTrackEnded);
        await this.unpublishMic(track);
        return;
      }
      this.micTrack = track;
      this.controller.attachTrack(track);
    } catch (error) {
      if (track !== null) {
        track.off(TrackEvent.Muted, this.onTrackMuted);
        track.off(TrackEvent.Unmuted, this.onTrackUnmuted);
        rawTrack.removeEventListener("ended", this.onTrackEnded);
        await this.unpublishMic(track);
      }
      await this.teardownMic();
      throw error;
    }
  }

  private teardownMic(): Promise<void> {
    const track = this.micTrack;
    const raw = this.rawStream;
    this.micTrack = null;
    this.rawStream = null;

    if (track !== null) {
      track.off(TrackEvent.Muted, this.onTrackMuted);
      track.off(TrackEvent.Unmuted, this.onTrackUnmuted);
    }
    if (raw !== null) {
      for (const mediaTrack of raw.getTracks()) {
        mediaTrack.removeEventListener("ended", this.onTrackEnded);
      }
    }
    this.controller.detachTrack();

    // The SDK only mutes an ended user-provided track (livekit-client 2.25), so
    // stopping it would leave the publication behind and a Retry would add a
    // second source=microphone publication for the rest of the call
    // (design §9.1). Unpublish explicitly, and serialize teardowns so a new
    // publish never races a pending unpublish. Never rejects: teardown runs on
    // error and unmount paths.
    const previous = this.micTeardown;
    const teardown = (async (): Promise<void> => {
      if (previous !== null) {
        await previous;
      }
      if (track !== null) {
        await this.unpublishMic(track);
      }
      if (raw !== null) {
        for (const mediaTrack of raw.getTracks()) {
          mediaTrack.stop();
        }
      }
    })();
    this.micTeardown = teardown.then(
      () => undefined,
      () => undefined,
    );
    return this.micTeardown;
  }

  private async unpublishMic(track: LocalAudioTrack): Promise<void> {
    try {
      await this.room.localParticipant.unpublishTrack(track);
    } catch {
      // The socket may already be gone; the local track is released below.
    } finally {
      track.stop();
    }
  }

  private readonly onTrackMuted = (): void => {
    this.controller.notifyExternalMute();
  };

  private readonly onTrackUnmuted = (): void => {
    this.controller.notifyExternalUnmute();
  };

  private readonly onTrackEnded = (): void => {
    this.controller.notifyDeviceLost();
  };

  /**
   * The manual-mute latch as the wire value. Only the latch is intent; the
   * gate's open/close is transport, not a decision by the rider (#2869).
   */
  private micIntent(): MicIntent {
    return this.controller.getSnapshot().isMuted ? "muted" : "on";
  }

  /**
   * Publishes the intent as a participant attribute so the other riders can
   * tell a manual mute from a closed hands-free gate.
   *
   * Single writer, latest wins (#2874): at most one `setAttributes` runs at a
   * time, and an intent that arrives while it is in flight replaces the wanted
   * one and is flushed once the call settles, so a burst ends with the last
   * intent on the wire. A rejected write keeps the wanted intent and is retried
   * with a capped backoff (`MIC_RETRY_DELAYS_MS`); after that the next latch
   * change or forced publish tries again.
   *
   * `force` republishes the current value after a connect/reconnect, where the
   * room may have lost the previous state. The attribute is a view for other
   * riders, never a precondition for the call, the gate or the latch, so a
   * failure is logged and swallowed.
   */
  private publishMicIntent(force = false): void {
    if (this.controller.getSnapshot().state === "Suspended") {
      // The link is down and `disconnected` cleared the latch, so any write
      // here would tell the room "on". Every caller republishes once the
      // reconnect has restored the latch (#2872).
      return;
    }
    const intent = this.micIntent();
    this.wantedMicIntent = intent;
    // A fresh intent (or a forced publish) supersedes a scheduled retry: flush
    // now and start the backoff over.
    this.micRetryAttempt = 0;
    this.clearMicRetryTimer();
    if (force) {
      // Survives a rejection so the retry still sends a value that already
      // matches `publishedMicIntent` (a reconnect may have wiped it).
      this.micForcePending = true;
    }
    this.micPublishQueued =
      this.micForcePending || intent !== this.publishedMicIntent;
    if (this.micPublishInFlight) {
      // The write in flight flushes the latest wanted intent when it settles.
      return;
    }
    if (!this.micPublishQueued) {
      return;
    }
    void this.flushMicIntent();
  }

  /**
   * Sends the wanted intent when a write is owed. Callers only arm the queue
   * and in-flight flags; this method is the one owner of `setAttributes`, which
   * is what keeps a burst from interleaving two writes (#2874).
   */
  private async flushMicIntent(): Promise<void> {
    if (
      this.micPublishInFlight ||
      this.leaving ||
      this.authFailed ||
      !this.micPublishQueued
    ) {
      return;
    }
    if (this.controller.getSnapshot().state === "Suspended") {
      return;
    }
    const intent = this.wantedMicIntent;
    if (intent === null) {
      this.micPublishQueued = false;
      return;
    }
    this.micPublishInFlight = true;
    // Consume the obligation this write satisfies; a forced publish that
    // arrives while it is in flight sets the flag again.
    const forced = this.micForcePending;
    this.micForcePending = false;
    let published = false;
    try {
      await this.room.localParticipant.setAttributes({
        [MIC_ATTRIBUTE]: intent,
      });
      // Only a settled write counts as published: recording it before the call
      // would make every later publish a no-op after a rejection (#2874).
      this.publishedMicIntent = intent;
      this.micRetryAttempt = 0;
      published = true;
    } catch (error) {
      // One log per intent, not per retry.
      if (this.micRetryAttempt === 0) {
        console.warn("could not publish the mic intent", error);
      }
    } finally {
      this.micPublishInFlight = false;
    }
    if (!published) {
      // A rejected forced write is still owed even though the wanted value may
      // equal the cached one; keep both and retry later.
      this.micForcePending = forced || this.micForcePending;
      this.micPublishQueued =
        this.micForcePending ||
        this.wantedMicIntent !== this.publishedMicIntent;
      // A stopped call publishes nothing more.
      if (this.micPublishQueued && !this.leaving && !this.authFailed) {
        this.scheduleMicRetry();
      }
      return;
    }
    this.micPublishQueued =
      this.micForcePending || this.wantedMicIntent !== this.publishedMicIntent;
    if (this.micPublishQueued && !this.leaving) {
      // A newer intent (or a forced republish) arrived while this one was in
      // flight; send the latest value now.
      void this.flushMicIntent();
    }
  }

  private scheduleMicRetry(): void {
    if (this.controller.getSnapshot().state === "Suspended") {
      // The reconnect force-publishes the restored intent; no retry races it.
      return;
    }
    const delayMs = MIC_RETRY_DELAYS_MS[this.micRetryAttempt];
    if (delayMs === undefined) {
      // Bounded: give up until the next latch change or forced publish.
      return;
    }
    this.micRetryAttempt += 1;
    this.clearMicRetryTimer();
    this.micRetryTimer = setTimeout(() => {
      this.micRetryTimer = null;
      void this.flushMicIntent();
    }, delayMs);
  }

  private clearMicRetryTimer(): void {
    if (this.micRetryTimer !== null) {
      clearTimeout(this.micRetryTimer);
      this.micRetryTimer = null;
    }
  }

  /**
   * Restores the pre-reconnect latch and republishes the intent in one write.
   *
   * A media reconnect is either a resume, where the server keeps the
   * participant and its attributes, or a full SDK restart (`sendLeave` plus a
   * fresh join whose token carries no attributes), so the intent is always
   * sent again. The controller notification is wrapped because restoring the
   * latch also notifies this class, which would otherwise publish the same
   * value first (#2869, #2872).
   */
  private republishAfterReconnect(): void {
    this.restoringLatch = true;
    try {
      this.controller.notifyReconnected();
    } finally {
      this.restoringLatch = false;
    }
    this.publishMicIntent(true);
  }

  /**
   * The controller publishes a new snapshot for every gate move as well, so
   * this only reacts to a change of the latch: VAD open/close must never reach
   * the attribute.
   */
  private readonly onTransmitChanged = (): void => {
    // While the link is down, the roster still follows the live latch - a tap
    // during the outage must show on the local row at once - but nothing is
    // published: `disconnected` clears the latch until `reconnected` restores
    // it (design §8.4), and a write here would flip every other rider's view
    // of this rider to "on". The reconnect republishes the restored latch, and
    // that restore is its single write (#2869, #2872).
    if (
      this.controller.getSnapshot().state === "Suspended" ||
      this.restoringLatch
    ) {
      this.refreshParticipants();
      return;
    }
    // Compare against the wanted intent: a failed publish must not make a
    // later toggle back to the previously published value a no-op (#2874).
    if (this.micIntent() === this.wantedMicIntent) {
      return;
    }
    this.refreshParticipants();
    this.publishMicIntent();
  };

  private scheduleTokenRefresh(expiresAt: string): void {
    this.clearRefreshTimer();
    const delayMs =
      Date.parse(expiresAt) - Date.now() - TOKEN_REFRESH_LEAD_MS;
    if (!Number.isFinite(delayMs)) {
      return;
    }
    this.refreshTimer = setTimeout(
      () => {
        void this.refreshToken();
      },
      Math.max(0, delayMs),
    );
  }

  private async refreshToken(): Promise<void> {
    if (this.leaving || this.authFailed) {
      return;
    }
    const generation = this.generation;
    try {
      const response = await this.deps.joinRoom(this.roomId);
      if (!this.isCurrent(generation)) {
        return;
      }
      this.applyJoinResponse(response);
    } catch (error) {
      if (!this.isCurrent(generation)) {
        return;
      }
      // An auth failure is never a transient refresh hiccup: surface it and
      // stop the call. Other failures keep the previous semantics - a stale
      // refresh is retried on the next reconnect and the live call continues,
      // because the token is validated at connect.
      if (isAuthFailure(error)) {
        await this.handleAuthFailure(error);
      }
    }
  }

  private applyJoinResponse(response: JoinResponse): void {
    this.token = response.token;
    this.url = response.url;
    this.roomName = response.room.name;
    this.tokenExpiresAt = Date.parse(response.expiresAt);
    this.scheduleTokenRefresh(response.expiresAt);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private handleJoinError(error: unknown): void {
    this.clearRefreshTimer();
    if (error instanceof ApiRequestError) {
      const auth = isAuthFailure(error);
      const code = error.code;
      if (auth) {
        // A revoked session must not be resurrected by a socket event.
        this.authFailed = true;
      }
      this.errorCode = auth ? authFailureCode(error) : code;
      this.setPhase(code === "ROOM_FULL" ? "prejoin" : "error");
      return;
    }
    if (isPermissionError(error)) {
      this.controller.notifyPermissionDenied();
    }
    this.setPhase("error");
  }

  private setPhase(phase: CallPhase): void {
    if (this.phase === phase) {
      this.emit();
      return;
    }
    this.phase = phase;
    this.refreshParticipants();
  }

  private refreshParticipants(): void {
    this.emit(this.buildParticipants());
  }

  private buildParticipants(): ParticipantView[] {
    const speakers = new Set(
      this.room.activeSpeakers.map((speaker) => speaker.identity),
    );
    const local = this.room.localParticipant;
    const result: ParticipantView[] = [
      {
        identity: local.identity.length > 0 ? local.identity : this.me.user.id,
        name:
          local.name !== undefined && local.name.length > 0
            ? local.name
            : this.me.user.name,
        pictureUrl: this.me.user.pictureUrl,
        isSpeaking: speakers.has(local.identity),
        isLocal: true,
        isMutedByUser: this.controller.getSnapshot().isMuted,
      },
    ];
    for (const participant of this.room.remoteParticipants.values()) {
      result.push(this.toView(participant, speakers));
    }
    return result;
  }

  private toView(
    participant: LiveKitParticipant,
    speakers: ReadonlySet<string>,
  ): ParticipantView {
    return {
      identity: participant.identity,
      name:
        participant.name !== undefined && participant.name.length > 0
          ? participant.name
          : participant.identity,
      pictureUrl: parsePicture(participant.metadata),
      isSpeaking: speakers.has(participant.identity),
      isLocal: false,
      isMutedByUser: participant.attributes[MIC_ATTRIBUTE] === "muted",
    };
  }

  private emit(participants?: ParticipantView[]): void {
    const next: CallSnapshot = {
      phase: this.phase,
      roomName: this.roomName,
      participants: participants ?? this.snapshot.participants,
      reconnectAttempt: this.reconnectAttempt,
      reconnectMaxAttempts: RECONNECT_MAX_ATTEMPTS,
      errorCode: this.errorCode,
      audioBlocked: !this.room.canPlaybackAudio,
    };
    const previous = this.snapshot;
    if (
      previous.phase === next.phase &&
      previous.roomName === next.roomName &&
      previous.participants === next.participants &&
      previous.reconnectAttempt === next.reconnectAttempt &&
      previous.errorCode === next.errorCode &&
      previous.audioBlocked === next.audioBlocked
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
