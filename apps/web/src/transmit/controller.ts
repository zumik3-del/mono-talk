import { takeAudioContext } from "./audioUnlock";
import {
  CAP_CUE_DURATION_MS,
  CAP_CUE_FREQUENCY_HZ,
  CAP_CUE_GAIN,
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_HANGOVER_MS,
  VAD_OPEN_THRESHOLD_DBFS,
} from "./constants";
import { TransmitMachine, type TransmitState } from "./machine";
import workletUrl from "./vad-worklet.ts?worker&url";
import type { VadProbeMessage } from "./vad-worklet";

/**
 * DOM-facing transmit controller (design §8.3, §8.4).
 *
 * Owns the published mic track, the mute latch and the VAD loop. It is a plain
 * class outside React: render latency never sits between a VAD decision and
 * RTP, and a re-render can never open or close the gate. React subscribes via
 * `useSyncExternalStore`.
 */

/** Minimal surface of a LiveKit `LocalAudioTrack` the machine needs. */
export interface MuteableTrack {
  readonly isMuted: boolean;
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
}

export type TransmitError = "permission" | "device" | "unsupported" | null;

export interface TransmitSnapshot {
  readonly state: TransmitState;
  /** `Open` or `Hangover`: the rider's voice is (still) being sent. */
  readonly isTransmitting: boolean;
  /** Manual mute latch is set. */
  readonly isMuted: boolean;
  /** The 30 s cap force-muted the gate; re-arms after 2 s of silence. */
  readonly isAutoMuted: boolean;
  readonly error: TransmitError;
}

type Listener = () => void;

export interface TransmitControllerOptions {
  readonly now?: () => number;
  /**
   * Energy-gate thresholds from the device sensitivity setting, captured when
   * the controller is created. The defaults reproduce the fixed production
   * thresholds exactly.
   */
  readonly vadOpenThresholdDbfs?: number;
  readonly vadCloseThresholdDbfs?: number;
}

function initialSnapshot(): TransmitSnapshot {
  return {
    state: "Armed",
    isTransmitting: false,
    isMuted: false,
    isAutoMuted: false,
    error: null,
  };
}

export class TransmitController {
  private readonly machine: TransmitMachine;
  private readonly listeners = new Set<Listener>();
  private readonly vadOpenThreshold: number;
  private readonly vadCloseThreshold: number;

  private track: MuteableTrack | null = null;
  private mediaTrack: MediaStreamTrack | null = null;
  private audioContext: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;
  private hangoverTimer: ReturnType<typeof setTimeout> | null = null;
  /** Removes the one-time gesture listeners that resume a blocked context. */
  private gestureDisarm: (() => void) | null = null;

  /** Self-initiated mute/unmute echoes to swallow (see `notifyExternalMute`). */
  private expectedMuteEchoes = 0;
  private expectedUnmuteEchoes = 0;

  private error: TransmitError = null;
  private snapshot: TransmitSnapshot = initialSnapshot();
  private stopped = false;

  constructor(options: TransmitControllerOptions = {}) {
    this.vadOpenThreshold =
      options.vadOpenThresholdDbfs ?? VAD_OPEN_THRESHOLD_DBFS;
    this.vadCloseThreshold =
      options.vadCloseThresholdDbfs ?? VAD_CLOSE_THRESHOLD_DBFS;
    this.machine = new TransmitMachine({
      actions: {
        muteTrack: () => {
          void this.applyMute();
        },
        unmuteTrack: () => {
          void this.applyUnmute();
        },
        cue: () => {
          // Play after the mute has been applied, never before it: the cue is
          // local only but must not ride the outgoing audio.
          queueMicrotask(() => {
            this.playCapCue();
          });
        },
      },
      now: options.now,
      closeThresholdDbfs: this.vadCloseThreshold,
      onChange: (previous, next) => {
        this.handleStateChange(previous, next);
      },
    });
  }

  getSnapshot = (): TransmitSnapshot => this.snapshot;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Attaches the published track; actions are fire-and-forget by design. */
  attachTrack(track: MuteableTrack): void {
    this.track = track;
    this.error = null;
    this.refresh();
  }

  detachTrack(): void {
    this.track = null;
  }

  /**
   * Creates and unlocks the analysis AudioContext. A context unlocked by the
   * room-card tap is reused; without a gesture (direct load or reload) the
   * fresh context stays suspended, so a one-time pointerdown/keydown listener
   * resumes it before the worklet can run.
   */
  prepare(): void {
    if (this.audioContext !== null) {
      if (this.audioContext.state === "suspended") {
        this.armGestureResume(this.audioContext);
      }
      void this.audioContext.resume().catch(() => undefined);
      return;
    }
    if (typeof AudioContext === "undefined") {
      this.fail("unsupported");
      return;
    }
    const context = this.acquireContext();
    if (context === null) {
      this.fail("unsupported");
      return;
    }
    this.audioContext = context;
    if (context.state === "suspended") {
      this.armGestureResume(context);
      void context.resume().catch(() => undefined);
    }
  }

  /**
   * Starts the VAD loop over the mic's media track, after the track has been
   * published muted. The AudioContext was unlocked by `prepare()` (or, without
   * a gesture, resumes on the first pointerdown/keydown).
   */
  async start(
    mediaTrack: MediaStreamTrack,
  ): Promise<MediaStreamTrack | null> {
    this.stopped = false;
    if (this.mediaTrack === mediaTrack && this.destinationNode !== null) {
      return this.destinationNode.stream.getAudioTracks()[0] ?? null;
    }
    this.stopNodes();

    this.mediaTrack = mediaTrack;
    if (typeof AudioContext === "undefined") {
      this.fail("unsupported");
      return null;
    }

    let context = this.audioContext;
    if (context === null || context.state === "closed") {
      const acquired = this.acquireContext();
      if (acquired === null) {
        this.fail("unsupported");
        return null;
      }
      context = acquired;
      this.audioContext = context;
    }

    if (context.state === "suspended") {
      this.armGestureResume(context);
    }

    if (context.audioWorklet === undefined) {
      this.fail("unsupported");
      return null;
    }

    try {
      await context.audioWorklet.addModule(workletUrl);
      const source = context.createMediaStreamSource(
        new MediaStream([mediaTrack]),
      );
      const node = new AudioWorkletNode(context, "mono-talk-vad", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        // Sensitivity is fixed for the life of the node: the device setting is
        // read when the call session (and so this controller) is created, so a
        // slider change applies at the next join without touching the audio
        // graph mid-call.
        processorOptions: {
          openThresholdDbfs: this.vadOpenThreshold,
          closeThresholdDbfs: this.vadCloseThreshold,
        },
      });
      node.port.onmessage = (event: MessageEvent<unknown>) => {
        this.handleProbe(event.data);
      };
      // A silent sink keeps the analysis branch pulling frames; the second
      // branch is the track the session publishes. Muting that track disables
      // only the destination node, so the raw capture keeps feeding the VAD.
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(node).connect(sink).connect(context.destination);
      const destination = context.createMediaStreamDestination();
      source.connect(destination);
      this.sourceNode = source;
      this.workletNode = node;
      this.destinationNode = destination;
      if (context.state === "suspended") {
        await context.resume().catch(() => undefined);
      }
      this.error = null;
      this.refresh();
      return destination.stream.getAudioTracks()[0] ?? null;
    } catch (error) {
      console.error("VAD worklet failed to start", error);
      this.fail("unsupported");
      return null;
    }
  }

  /** Stops capture analysis. The published track is owned by the session. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearHangoverTimer();
    this.mediaTrack = null;
    this.track = null;
    this.disarmGestureResume();
    this.stopNodes();
    const context = this.audioContext;
    this.audioContext = null;
    if (context !== null) {
      await context.close().catch(() => undefined);
    }
    this.error = null;
    this.refresh();
  }

  /** Rider tapped mute. */
  requestMute(): void {
    this.machine.dispatch({ type: "muteRequested" });
    this.refresh();
  }

  /** Rider tapped unmute; the VAD re-evaluates on the next frame. */
  requestUnmute(): void {
    this.machine.dispatch({ type: "unmuteRequested" });
    this.refresh();
  }

  /** Link dropped: mute immediately and freeze the gate (design §8.7). */
  notifyDisconnected(): void {
    this.machine.dispatch({ type: "disconnected" });
    this.refresh();
  }

  /** Link restored: restore the pre-reconnect latch, never open the mic. */
  notifyReconnected(): void {
    this.machine.dispatch({ type: "reconnected" });
    this.refresh();
  }

  /**
   * A track mute event. Our own mute echoes are swallowed; a genuine external
   * mute reconciles to `ManualMuted` and is never silently cleared.
   */
  notifyExternalMute(): void {
    if (this.expectedMuteEchoes > 0) {
      this.expectedMuteEchoes -= 1;
      return;
    }
    this.machine.dispatch({ type: "track:muted" });
    this.refresh();
  }

  notifyExternalUnmute(): void {
    if (this.expectedUnmuteEchoes > 0) {
      this.expectedUnmuteEchoes -= 1;
      return;
    }
    this.machine.dispatch({ type: "track:unmuted" });
    this.refresh();
  }

  notifyPermissionDenied(): void {
    this.fail("permission");
  }

  notifyDeviceLost(): void {
    this.fail("device");
  }

  /** A fresh track was acquired after an error. */
  notifyTrackAcquired(): void {
    this.machine.dispatch({ type: "trackAcquired" });
    this.error = null;
    this.refresh();
  }

  private handleProbe(data: unknown): void {
    if (this.stopped || !isProbeMessage(data)) {
      return;
    }
    if (data.speech) {
      this.machine.dispatch({ type: "vad:speech", at: data.at });
    }
    if (data.silence) {
      this.machine.dispatch({ type: "vad:silence", at: data.at });
    }
    this.machine.dispatch({
      type: "vad:tick",
      rmsDb: data.rmsDb,
      at: data.at,
    });
    this.refresh();
  }

  private handleStateChange(
    previous: TransmitState,
    next: TransmitState,
  ): void {
    if (next === "Hangover") {
      this.scheduleHangoverExpiry();
    } else if (previous === "Hangover") {
      this.clearHangoverTimer();
    }
  }

  /**
   * Fallback for the frame-driven hangover expiry. In a hidden tab the timer
   * may be throttled, which is why the machine also expires the hangover from
   * the worklet tick.
   */
  private scheduleHangoverExpiry(): void {
    this.clearHangoverTimer();
    this.hangoverTimer = setTimeout(() => {
      this.hangoverTimer = null;
      this.machine.dispatch({ type: "hangoverExpired" });
      this.refresh();
    }, VAD_HANGOVER_MS);
  }

  private clearHangoverTimer(): void {
    if (this.hangoverTimer !== null) {
      clearTimeout(this.hangoverTimer);
      this.hangoverTimer = null;
    }
  }

  private async applyMute(): Promise<void> {
    const track = this.track;
    if (track === null || track.isMuted) {
      return;
    }
    this.expectedMuteEchoes += 1;
    this.clearStaleEcho("mute");
    try {
      await track.mute();
    } catch (error) {
      this.expectedMuteEchoes = Math.max(0, this.expectedMuteEchoes - 1);
      console.error("mute failed", error);
      this.fail("device");
    }
  }

  private async applyUnmute(): Promise<void> {
    const track = this.track;
    if (track === null || !track.isMuted) {
      return;
    }
    if (this.machine.state === "Suspended") {
      // Never open the mic into a dead socket.
      return;
    }
    this.expectedUnmuteEchoes += 1;
    this.clearStaleEcho("unmute");
    try {
      await track.unmute();
    } catch (error) {
      this.expectedUnmuteEchoes = Math.max(0, this.expectedUnmuteEchoes - 1);
      console.error("unmute failed", error);
      this.fail("device");
    }
  }

  /**
   * A self-initiated mute/unmute always emits a track event on the next
   * microtask. If the event never arrives (e.g. the SDK short-circuits), a
   * stale expectation must not swallow a later genuine external mute.
   */
  private clearStaleEcho(kind: "mute" | "unmute"): void {
    setTimeout(() => {
      if (kind === "mute") {
        this.expectedMuteEchoes = 0;
      } else {
        this.expectedUnmuteEchoes = 0;
      }
    }, 1_000);
  }

  /**
   * Takes the context unlocked by the room-card tap, or creates one at 48 kHz.
   * The caller has already checked that `AudioContext` exists.
   */
  private acquireContext(): AudioContext | null {
    const shared = takeAudioContext();
    if (shared !== null && shared.state !== "closed") {
      return shared;
    }
    try {
      return new AudioContext({ sampleRate: 48_000 });
    } catch {
      try {
        return new AudioContext();
      } catch {
        return null;
      }
    }
  }

  /**
   * Resumes a context created without a user gesture on the first pointerdown
   * or keydown, then removes itself. The call itself keeps working while
   * suspended; only the VAD worklet waits for the resume.
   */
  private armGestureResume(context: AudioContext): void {
    if (this.gestureDisarm !== null || typeof document === "undefined") {
      return;
    }
    const resume = (): void => {
      if (context.state === "closed") {
        this.disarmGestureResume();
        return;
      }
      void context
        .resume()
        .then(() => {
          if (context.state === "running") {
            this.disarmGestureResume();
          }
        })
        .catch(() => undefined);
    };
    document.addEventListener("pointerdown", resume);
    document.addEventListener("keydown", resume);
    this.gestureDisarm = () => {
      document.removeEventListener("pointerdown", resume);
      document.removeEventListener("keydown", resume);
    };
  }

  private disarmGestureResume(): void {
    if (this.gestureDisarm !== null) {
      this.gestureDisarm();
      this.gestureDisarm = null;
    }
  }

  private playCapCue(): void {
    const context = this.audioContext;
    if (context === null || context.state === "closed") {
      return;
    }
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = CAP_CUE_FREQUENCY_HZ;
    gain.gain.value = CAP_CUE_GAIN;
    oscillator.connect(gain).connect(context.destination);
    const start = context.currentTime;
    oscillator.start(start);
    oscillator.stop(start + CAP_CUE_DURATION_MS / 1_000);
  }

  private fail(error: TransmitError): void {
    this.error = error;
    this.machine.dispatch({
      type: error === "permission" ? "micPermissionDenied" : "deviceLost",
    });
    this.refresh();
  }

  private refresh(): void {
    const next: TransmitSnapshot = {
      state: this.machine.state,
      isTransmitting: this.machine.isTransmitting,
      isMuted: this.machine.isLatched,
      isAutoMuted: this.machine.isAutoMuted,
      error: this.error,
    };
    if (
      next.state === this.snapshot.state &&
      next.isTransmitting === this.snapshot.isTransmitting &&
      next.isMuted === this.snapshot.isMuted &&
      next.isAutoMuted === this.snapshot.isAutoMuted &&
      next.error === this.snapshot.error
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private stopNodes(): void {
    if (this.workletNode !== null) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.sourceNode !== null) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.destinationNode !== null) {
      for (const track of this.destinationNode.stream.getTracks()) {
        track.stop();
      }
      this.destinationNode.disconnect();
      this.destinationNode = null;
    }
  }
}

function isProbeMessage(value: unknown): value is VadProbeMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const probe = value as Partial<VadProbeMessage>;
  return (
    probe.type === "vad" &&
    typeof probe.rmsDb === "number" &&
    typeof probe.at === "number" &&
    typeof probe.speech === "boolean" &&
    typeof probe.silence === "boolean"
  );
}
