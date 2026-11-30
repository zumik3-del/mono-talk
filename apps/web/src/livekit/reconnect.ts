import {
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_JITTER_RATIO,
  RECONNECT_MAX_ATTEMPTS,
  RECONNECT_MAX_DELAY_MS,
} from "../transmit/constants";

/**
 * Pure reconnect backoff policy (design §8.7): 250 ms * 2^n, capped at 8 s,
 * ±20 % jitter, 12 attempts. Kept separate from the LiveKit session so the
 * schedule can be unit-tested with a seeded random source.
 */
export interface BackoffOptions {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
}

/** Delay before attempt `attempt` (0-based). */
export function reconnectDelay(
  attempt: number,
  random: () => number = Math.random,
  options: BackoffOptions = {},
): number {
  const base = options.baseDelayMs ?? RECONNECT_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
  const jitter = options.jitterRatio ?? RECONNECT_JITTER_RATIO;
  const exponent = Math.max(0, attempt);
  const raw = Math.min(max, base * 2 ** exponent);
  const factor = 1 + (random() * 2 - 1) * jitter;
  return Math.round(raw * factor);
}

export { RECONNECT_MAX_ATTEMPTS };
