/**
 * Hands-free transmit constants (design §8.4).
 *
 * Single source of truth for the VAD probe, the machine timings and the
 * reconnect policy. Tuning a real ride changes these values, never a code
 * path.
 */

/** Analysis window produced by the worklet: one Opus frame. */
export const VAD_WINDOW_MS = 20;

/** RMS at or above this level counts as speech. */
export const VAD_OPEN_THRESHOLD_DBFS = -38;

/** RMS below this level counts as silence (7 dB hysteresis). */
export const VAD_CLOSE_THRESHOLD_DBFS = -45;

/** How long the open threshold must hold before the gate opens. */
export const VAD_OPEN_CONFIRM_MS = 40;

/** How long the close threshold must hold before the gate closes. */
export const VAD_CLOSE_CONFIRM_MS = 250;

/** Tail kept open after the close threshold is confirmed. */
export const VAD_HANGOVER_MS = 400;

/** Hard cap on one continuous transmission, then latch to `Capped`. */
export const MAX_CONTINUOUS_TRANSMIT_MS = 30_000;

/** Silence below the close threshold needed to re-arm a capped gate. */
export const CAP_REARM_MS = 2_000;

/** Low-gain local cue played after the cap mutes the track (never sent). */
export const CAP_CUE_DURATION_MS = 150;
export const CAP_CUE_FREQUENCY_HZ = 440;
export const CAP_CUE_GAIN = 0.04;

/** Reconnect backoff: 250 ms * 2^n, capped at 8 s, ±20 % jitter, 12 tries. */
export const RECONNECT_BASE_DELAY_MS = 250;
export const RECONNECT_MAX_DELAY_MS = 8_000;
export const RECONNECT_JITTER_RATIO = 0.2;
export const RECONNECT_MAX_ATTEMPTS = 12;

/** Token refresh happens this long before the JWT expiry (design §8.7). */
export const TOKEN_REFRESH_LEAD_MS = 15 * 60 * 1_000;

/** Opus publishing target: ~24 kbps mono with DTX and RED. */
export const OPUS_MAX_BITRATE = 24_000;
