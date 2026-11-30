import {
  CAP_REARM_MS,
  MAX_CONTINUOUS_TRANSMIT_MS,
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_HANGOVER_MS,
} from "./constants";

/**
 * Hands-free transmit state machine (design §8.4).
 *
 * One talk mode: the published track is muted at join and the local VAD is the
 * only thing that opens it. Manual mute is a latch laid over the VAD.
 *
 * The class is deliberately outside React and free of timers: every event
 * carries (or borrows) an audio-clock timestamp, so a hidden tab whose timers
 * are throttled still advances the cap and the hangover on the next worklet
 * frame. Track actions are injected, which keeps the whole machine unit-
 * testable without a browser.
 */

export const TRANSMIT_STATES = [
  "Armed",
  "Open",
  "Hangover",
  "Capped",
  "ManualMuted",
  "Suspended",
  "Error",
] as const;

export type TransmitState = (typeof TRANSMIT_STATES)[number];

export const TRANSMIT_EVENT_TYPES = [
  "vad:speech",
  "vad:silence",
  "vad:tick",
  "hangoverExpired",
  "muteRequested",
  "unmuteRequested",
  "disconnected",
  "reconnected",
  "track:muted",
  "track:unmuted",
  "micPermissionDenied",
  "deviceLost",
  "trackAcquired",
] as const;

export type TransmitEventType = (typeof TRANSMIT_EVENT_TYPES)[number];

export interface VadTickEvent {
  readonly type: "vad:tick";
  readonly rmsDb: number;
  /** Audio-clock timestamp in milliseconds. */
  readonly at: number;
}

export interface TimedEvent {
  readonly type: Exclude<TransmitEventType, "vad:tick">;
  /** Defaults to the injected clock. */
  readonly at?: number;
}

export type TransmitEvent = VadTickEvent | TimedEvent;

export interface TransmitActions {
  /** Mutes the published track; must never unpublish it. */
  readonly muteTrack: () => void;
  /** Unmutes the published track; the only transmit switch. */
  readonly unmuteTrack: () => void;
  /** Local low-gain cap cue, played after the mute (never transmitted). */
  readonly cue: () => void;
}

export interface TransmitMachineOptions {
  readonly actions: TransmitActions;
  readonly now?: () => number;
  /**
   * Close-threshold override (7 dB below the configured open threshold). It
   * governs only the cap's 2 s silence re-arm; the gate itself lives in the
   * worklet. Defaults to the fixed production constant.
   */
  readonly closeThresholdDbfs?: number;
  readonly onChange?: (
    previous: TransmitState,
    next: TransmitState,
    event: TransmitEvent,
  ) => void;
}

export interface Transition {
  readonly to: TransmitState;
  readonly mute?: boolean;
  readonly unmute?: boolean;
  readonly cue?: boolean;
  readonly latch?: boolean;
}

function defaultNow(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

export class TransmitMachine {
  private current: TransmitState;
  private readonly actions: TransmitActions;
  private readonly now: () => number;
  private readonly closeThreshold: number;
  private readonly onChange: TransmitMachineOptions["onChange"];

  /** Manual mute latch; survives Suspended and is restored on reconnect. */
  private latched = false;
  /** The latch as it was when the link dropped (design §8.7). */
  private preReconnectMuted = false;

  private openAt: number | null = null;
  private silenceAt: number | null = null;
  private capAt: number | null = null;
  private belowCloseSince: number | null = null;

  constructor(options: TransmitMachineOptions, initial: TransmitState = "Armed") {
    this.actions = options.actions;
    this.now = options.now ?? defaultNow;
    this.closeThreshold =
      options.closeThresholdDbfs ?? VAD_CLOSE_THRESHOLD_DBFS;
    this.onChange = options.onChange;
    this.current = initial;
    this.latched = initial === "ManualMuted";
  }

  get state(): TransmitState {
    return this.current;
  }

  /** True while a manual mute latch is set. */
  get isLatched(): boolean {
    return this.latched;
  }

  /** True while voice is being (or is still allowed to be) transmitted. */
  get isTransmitting(): boolean {
    return this.current === "Open" || this.current === "Hangover";
  }

  get isAutoMuted(): boolean {
    return this.current === "Capped";
  }

  /**
   * Feeds one event. Returns the next state (which equals the previous state
   * for ignored events) so callers and tests never need to guess.
   */
  dispatch(event: TransmitEvent): TransmitState {
    const at = this.eventTime(event);
    const transition = this.resolve(event, at);
    if (transition === null) {
      return this.current;
    }

    const previous = this.current;
    this.current = transition.to;
    if (transition.latch !== undefined) {
      this.latched = transition.latch;
    }
    this.applyEnter(previous, transition.to, at);

    if (transition.mute === true) {
      this.actions.muteTrack();
    }
    if (transition.unmute === true) {
      this.actions.unmuteTrack();
    }
    if (transition.cue === true) {
      this.actions.cue();
    }
    if (previous !== this.current) {
      this.onChange?.(previous, this.current, event);
    }
    return this.current;
  }

  private eventTime(event: TransmitEvent): number {
    if (event.at !== undefined) {
      return event.at;
    }
    return this.now();
  }

  private resolve(event: TransmitEvent, at: number): Transition | null {
    const type = event.type;

    if (type === "micPermissionDenied" || type === "deviceLost") {
      return { to: "Error", mute: true };
    }

    if (type === "disconnected") {
      if (this.current === "Suspended") {
        return null;
      }
      this.preReconnectMuted = this.latched || this.current === "ManualMuted";
      return { to: "Suspended", mute: true, latch: false };
    }

    switch (this.current) {
      case "Armed":
        return this.resolveArmed(event, at);
      case "Open":
        return this.resolveOpen(event, at);
      case "Hangover":
        return this.resolveHangover(event, at);
      case "Capped":
        return this.resolveCapped(event, at);
      case "ManualMuted":
        return this.resolveManualMuted(event);
      case "Suspended":
        return this.resolveSuspended(event);
      case "Error":
        return this.resolveError(event);
    }
  }

  private resolveArmed(event: TransmitEvent, at: number): Transition | null {
    switch (event.type) {
      case "vad:speech":
        this.openAt = at;
        return { to: "Open", unmute: true };
      case "vad:silence":
      case "vad:tick":
      case "hangoverExpired":
      case "unmuteRequested":
      case "track:unmuted":
        return null;
      case "muteRequested":
        return { to: "ManualMuted", mute: true, latch: true };
      case "track:muted":
        // An external mute is a latch, never silently cleared. The track is
        // already muted, so no round trip is needed.
        return { to: "ManualMuted", latch: true };
      case "reconnected":
      case "trackAcquired":
        return null;
      default:
        return null;
    }
  }

  private resolveOpen(event: TransmitEvent, at: number): Transition | null {
    switch (event.type) {
      case "vad:speech":
        return { to: "Open" };
      case "vad:silence":
        this.silenceAt = at;
        return { to: "Hangover" };
      case "vad:tick":
        if (this.capReached(at)) {
          this.capAt = at;
          this.belowCloseSince =
            (event as VadTickEvent).rmsDb < this.closeThreshold ? at : null;
          return { to: "Capped", mute: true, cue: true };
        }
        return null;
      case "hangoverExpired":
      case "unmuteRequested":
      case "track:unmuted":
      case "reconnected":
      case "trackAcquired":
        return null;
      case "muteRequested":
        return this.latchNow();
      case "track:muted":
        return { to: "ManualMuted", latch: true };
      default:
        return null;
    }
  }

  private resolveHangover(event: TransmitEvent, at: number): Transition | null {
    switch (event.type) {
      case "vad:speech":
        return { to: "Open" };
      case "vad:silence":
        return null;
      case "vad:tick":
        if (this.capReached(at)) {
          this.capAt = at;
          this.belowCloseSince =
            (event as VadTickEvent).rmsDb < this.closeThreshold ? at : null;
          return { to: "Capped", mute: true, cue: true };
        }
        // The worklet tick is the authoritative clock: timers are throttled in
        // hidden tabs, so the hangover must be able to expire on a frame.
        if (this.silenceAt !== null && at - this.silenceAt >= VAD_HANGOVER_MS) {
          return { to: "Armed", mute: true };
        }
        return null;
      case "hangoverExpired":
        return { to: "Armed", mute: true };
      case "unmuteRequested":
      case "track:unmuted":
      case "reconnected":
      case "trackAcquired":
        return null;
      case "muteRequested":
        return this.latchNow();
      case "track:muted":
        return { to: "ManualMuted", latch: true };
      default:
        return null;
    }
  }

  private resolveCapped(event: TransmitEvent, at: number): Transition | null {
    switch (event.type) {
      case "vad:tick": {
        const rmsDb = (event as VadTickEvent).rmsDb;
        if (rmsDb < this.closeThreshold) {
          if (this.belowCloseSince === null) {
            this.belowCloseSince = at;
          }
          const since = this.belowCloseSince;
          if (since !== null && at - since >= CAP_REARM_MS) {
            this.openAt = null;
            this.capAt = null;
            this.belowCloseSince = null;
            return { to: "Armed" };
          }
          return null;
        }
        this.belowCloseSince = null;
        return null;
      }
      case "vad:speech":
      case "vad:silence":
      case "hangoverExpired":
      case "unmuteRequested":
        return null;
      case "track:unmuted":
        // The cap keeps the track muted; an external unmute is undone.
        return { to: "Capped", mute: true };
      case "muteRequested":
        return { to: "ManualMuted", latch: true };
      case "track:muted":
        return null;
      default:
        return null;
    }
  }

  private resolveManualMuted(event: TransmitEvent): Transition | null {
    switch (event.type) {
      case "unmuteRequested":
        this.openAt = null;
        return { to: "Armed", latch: false };
      case "track:unmuted":
        // Rider intent wins: an external unmute must not clear the latch.
        return { to: "ManualMuted", mute: true };
      case "muteRequested":
      case "track:muted":
      case "vad:speech":
      case "vad:silence":
      case "vad:tick":
      case "hangoverExpired":
      case "reconnected":
      case "trackAcquired":
        return null;
      default:
        return null;
    }
  }

  private resolveSuspended(event: TransmitEvent): Transition | null {
    switch (event.type) {
      case "reconnected": {
        const muted = this.preReconnectMuted || this.latched;
        if (muted) {
          return { to: "ManualMuted", latch: true };
        }
        return { to: "Armed", latch: false };
      }
      case "muteRequested":
        this.latched = true;
        this.preReconnectMuted = true;
        return null;
      case "unmuteRequested":
        this.latched = false;
        this.preReconnectMuted = false;
        return null;
      case "track:muted":
        // Our own mute on disconnect echoes here; it is not rider intent and
        // must not flip the restored latch.
        return null;
      case "track:unmuted":
        // Never leave the mic open while suspended, but do not invent a latch.
        return { to: "Suspended", mute: true };
      case "vad:speech":
      case "vad:silence":
      case "vad:tick":
      case "hangoverExpired":
      case "trackAcquired":
        return null;
      default:
        return null;
    }
  }

  private resolveError(event: TransmitEvent): Transition | null {
    switch (event.type) {
      case "trackAcquired":
        this.openAt = null;
        return this.latched
          ? { to: "ManualMuted", latch: true }
          : { to: "Armed", latch: false };
      case "muteRequested":
        this.latched = true;
        return null;
      case "unmuteRequested":
        this.latched = false;
        return null;
      case "vad:speech":
      case "vad:silence":
      case "vad:tick":
      case "hangoverExpired":
      case "reconnected":
      case "track:muted":
      case "track:unmuted":
        return null;
      default:
        return null;
    }
  }

  private latchNow(): Transition {
    return { to: "ManualMuted", mute: true, latch: true };
  }

  private capReached(at: number): boolean {
    return this.openAt !== null && at - this.openAt >= MAX_CONTINUOUS_TRANSMIT_MS;
  }

  private applyEnter(
    previous: TransmitState,
    next: TransmitState,
    at: number,
  ): void {
    if (next !== "Open" && next !== "Hangover" && next !== "Capped") {
      this.openAt = null;
      this.silenceAt = null;
      this.capAt = null;
      this.belowCloseSince = null;
    }
    if (previous === next) {
      return;
    }
    if (next === "Armed") {
      this.openAt = null;
      this.capAt = null;
      this.belowCloseSince = null;
    }
    if (next === "Suspended") {
      this.openAt = null;
      this.silenceAt = null;
      this.capAt = null;
      this.belowCloseSince = null;
    }
    if (next === "ManualMuted") {
      this.openAt = null;
      this.capAt = null;
      this.belowCloseSince = null;
      this.latched = true;
    }
    if (previous === "ManualMuted" && next === "Armed") {
      this.latched = false;
    }
    if (next === "Capped" && this.capAt === null) {
      this.capAt = at;
    }
  }
}
