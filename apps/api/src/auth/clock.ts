/**
 * Injectable wall clock.
 *
 * Session TTLs, OAuth state expiry and rate-limit windows all read time from
 * here so tests can advance it without sleeping (design §12.1).
 */
export interface Clock {
  /** Current time as epoch milliseconds. */
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};
