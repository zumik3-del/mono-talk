import {
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_OPEN_THRESHOLD_DBFS,
} from "../transmit/constants";

/**
 * Device-level call preferences (design §8.4).
 *
 * Shared by the profile dialog and the call path. This module is deliberately
 * free of React and LiveKit: the dialog writes, `CallSession` reads at join
 * time, so opening the profile never pulls the call chunk into the header.
 *
 * Both readers tolerate a missing, blocked or corrupt `localStorage` and fall
 * back to today's behaviour.
 */

export const JOIN_MUTED_STORAGE_KEY = "mono-talk.joinMuted";
export const MIC_SENSITIVITY_STORAGE_KEY = "mono-talk.micSensitivity";

/**
 * Open thresholds for the slider steps, one per step index. The range input
 * runs left to right, so the list runs from the least sensitive step (left,
 * highest threshold: only loud speech opens the gate) to the most sensitive
 * step (right, lowest threshold: quiet speech opens the gate). The middle step
 * is the fixed production threshold, so an absent value reproduces today's
 * gate exactly.
 */
export const MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS = [
  -30, -34, -38, -42, -46,
] as const;

/** Index of `VAD_OPEN_THRESHOLD_DBFS` in the steps above (the default). */
export const DEFAULT_MIC_SENSITIVITY = 2;

/** Close threshold always sits this far below the open one (hysteresis). */
export const VAD_HYSTERESIS_DBFS =
  VAD_OPEN_THRESHOLD_DBFS - VAD_CLOSE_THRESHOLD_DBFS;

/** Slider bounds: 0 is the least sensitive step, MAX the most sensitive. */
export const MIN_MIC_SENSITIVITY = 0;
export const MAX_MIC_SENSITIVITY =
  MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS.length - 1;

export interface VadThresholds {
  readonly openThresholdDbfs: number;
  readonly closeThresholdDbfs: number;
}

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage.getItem(key);
  } catch {
    // Private mode or a blocked storage policy: behave as if nothing is stored.
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    // Persistence is best effort; the dialog must keep working without it.
  }
}

/** True when a join should start with the manual mute latch set. */
export function readJoinMuted(): boolean {
  return readStorage(JOIN_MUTED_STORAGE_KEY) === "true";
}

export function writeJoinMuted(muted: boolean): void {
  writeStorage(JOIN_MUTED_STORAGE_KEY, muted ? "true" : "false");
}

function clampLevel(level: number): number {
  if (!Number.isInteger(level)) {
    return DEFAULT_MIC_SENSITIVITY;
  }
  return Math.min(MAX_MIC_SENSITIVITY, Math.max(MIN_MIC_SENSITIVITY, level));
}

/** Current slider index; a corrupt value falls back to the default step. */
export function readMicSensitivity(): number {
  const stored = readStorage(MIC_SENSITIVITY_STORAGE_KEY);
  if (stored === null) {
    return DEFAULT_MIC_SENSITIVITY;
  }
  // Reject a blank value before parsing: `Number("")` and `Number("   ")` are
  // 0, so a corrupt preference would otherwise silently read as the least
  // sensitive step instead of the default one.
  const trimmed = stored.trim();
  if (trimmed === "") {
    return DEFAULT_MIC_SENSITIVITY;
  }
  const level = Number(trimmed);
  if (
    !Number.isFinite(level) ||
    !Number.isInteger(level) ||
    level < MIN_MIC_SENSITIVITY ||
    level > MAX_MIC_SENSITIVITY
  ) {
    return DEFAULT_MIC_SENSITIVITY;
  }
  return level;
}

export function writeMicSensitivity(level: number): void {
  writeStorage(MIC_SENSITIVITY_STORAGE_KEY, String(clampLevel(level)));
}

/**
 * Maps a slider step to gate thresholds. A higher step (further right on the
 * slider) is more sensitive: the open threshold drops, so quieter speech opens
 * the gate. The close threshold stays `VAD_HYSTERESIS_DBFS` below the open one,
 * so the gate hysteresis holds at every step.
 */
export function sensitivityThresholds(level: number): VadThresholds {
  const openThresholdDbfs =
    MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS[clampLevel(level)] ??
    VAD_OPEN_THRESHOLD_DBFS;
  return {
    openThresholdDbfs,
    closeThresholdDbfs: openThresholdDbfs - VAD_HYSTERESIS_DBFS,
  };
}

/** Thresholds for the stored sensitivity, read once when a call is created. */
export function readVadThresholds(): VadThresholds {
  return sensitivityThresholds(readMicSensitivity());
}
