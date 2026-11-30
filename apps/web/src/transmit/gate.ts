import {
  VAD_CLOSE_CONFIRM_MS,
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_OPEN_CONFIRM_MS,
  VAD_OPEN_THRESHOLD_DBFS,
} from "./constants";

/**
 * Pure energy gate (design §8.4, §12.2).
 *
 * Consumes one RMS value per 20 ms analysis window and emits `speech` when the
 * open threshold held long enough and `silence` when the close threshold held
 * long enough. The hysteresis lives here so the worklet and the unit tests
 * agree; the transmit machine owns the hangover, the cap and the mute latch.
 *
 * The gate is deliberately free of timers: the caller supplies the audio-clock
 * timestamp, which is what makes it work while the tab is hidden.
 */
export interface GateOptions {
  readonly openThresholdDbfs?: number;
  readonly closeThresholdDbfs?: number;
  readonly openConfirmMs?: number;
  readonly closeConfirmMs?: number;
}

/** Result of feeding one analysis window. */
export interface GateFrameResult {
  /** True on the window where the open confirmation completed. */
  readonly speech: boolean;
  /** True on the window where the close confirmation completed. */
  readonly silence: boolean;
  /** Gate state after this window. */
  readonly speaking: boolean;
}

/** Converts a mean-square value to dBFS (`-Infinity` for digital silence). */
export function meanSquareToDbfs(meanSquare: number): number {
  return meanSquare <= 0 ? Number.NEGATIVE_INFINITY : 10 * Math.log10(meanSquare);
}

/** Convenience for callers holding an RMS amplitude rather than power. */
export function rmsToDbfs(rms: number): number {
  return rms <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms);
}

export class EnergyGate {
  private readonly openThreshold: number;
  private readonly closeThreshold: number;
  private readonly openConfirmMs: number;
  private readonly closeConfirmMs: number;

  private speaking = false;
  private openSince: number | null = null;
  private closeSince: number | null = null;

  constructor(options: GateOptions = {}) {
    this.openThreshold = options.openThresholdDbfs ?? VAD_OPEN_THRESHOLD_DBFS;
    this.closeThreshold = options.closeThresholdDbfs ?? VAD_CLOSE_THRESHOLD_DBFS;
    this.openConfirmMs = options.openConfirmMs ?? VAD_OPEN_CONFIRM_MS;
    this.closeConfirmMs = options.closeConfirmMs ?? VAD_CLOSE_CONFIRM_MS;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  /** Feeds one window; `atMs` is the monotonically increasing audio clock. */
  push(rmsDb: number, atMs: number): GateFrameResult {
    if (!this.speaking) {
      const speech = this.evaluateOpen(rmsDb, atMs);
      return { speech, silence: false, speaking: this.speaking };
    }

    const silence = this.evaluateClose(rmsDb, atMs);
    return { speech: false, silence, speaking: this.speaking };
  }

  /** Drops any in-flight confirmation, e.g. when capture is re-acquired. */
  reset(): void {
    this.speaking = false;
    this.openSince = null;
    this.closeSince = null;
  }

  private evaluateOpen(rmsDb: number, atMs: number): boolean {
    if (rmsDb < this.openThreshold) {
      this.openSince = null;
      return false;
    }
    if (this.openSince === null) {
      this.openSince = atMs;
    }
    if (atMs - this.openSince < this.openConfirmMs) {
      return false;
    }
    this.openSince = null;
    this.closeSince = null;
    this.speaking = true;
    return true;
  }

  private evaluateClose(rmsDb: number, atMs: number): boolean {
    if (rmsDb >= this.closeThreshold) {
      this.closeSince = null;
      return false;
    }
    if (this.closeSince === null) {
      this.closeSince = atMs;
    }
    if (atMs - this.closeSince < this.closeConfirmMs) {
      return false;
    }
    this.closeSince = null;
    this.speaking = false;
    return true;
  }
}
