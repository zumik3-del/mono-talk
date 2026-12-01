/**
 * Wire contract and operational limits shared by the API, the web client and
 * the tests (design §2.2, §5, §11).
 *
 * These constants are the single source of truth: the API pre-check, the
 * LiveKit room cap and the nginx rate-limit zone must not disagree.
 */

/** Hard cap on participants in one room (invariant I6). */
export const MAX_PARTICIPANTS = 15;

/** Room name bounds after trimming (design §5.3). */
export const ROOM_NAME_MIN_LENGTH = 1;
export const ROOM_NAME_MAX_LENGTH = 40;

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Sliding session lifetime; renewed at most once per renewal interval. */
export const SESSION_SLIDING_TTL_MS = 30 * DAY_MS;
/** Absolute session lifetime that sliding renewal cannot exceed (design §13 Q2). */
export const SESSION_ABSOLUTE_TTL_MS = 90 * DAY_MS;
/** Renewal is written only when the last seen timestamp is older than this. */
export const SESSION_RENEW_INTERVAL_MS = HOUR_MS;

/** Single-use OAuth state lifetime (design §5.4). */
export const OAUTH_STATE_TTL_MS = 10 * MINUTE_MS;
/** LiveKit access-token lifetime (design §7.2). */
export const LIVEKIT_TOKEN_TTL_MS = 6 * HOUR_MS;

/** Cached LiveKit occupancy is refreshed when older than this (design §5.4). */
export const OCCUPANCY_CACHE_TTL_MS = 5 * SECOND_MS;
/** A join re-reads occupancy when the cache is older than this (design §7.2). */
export const JOIN_OCCUPANCY_STALE_MS = 2 * SECOND_MS;

/** LiveKit room lifetime settings (design §7.3). */
export const ROOM_EMPTY_TIMEOUT_SECONDS = 300;
export const ROOM_DEPARTURE_TIMEOUT_SECONDS = 20;

export const ROOM_IDLE_CLOSE_AFTER_MS = 60 * MINUTE_MS;
export const ROOM_IDLE_SWEEP_INTERVAL_MS = 5 * MINUTE_MS;
export const ROOM_IDLE_SWEEP_BATCH = 20;

/** Cookies owned by the API (design §6.4). */
export const SESSION_COOKIE_NAME = "__Host-mt_session";
export const OAUTH_COOKIE_NAME = "__Host-mt_oauth";
/** Response header carrying the per-request id (design §11.4). */
export const REQUEST_ID_HEADER = "x-request-id";

/** Fixed window used by every in-memory rate limit (design §11.3). */
export const RATE_LIMIT_WINDOW_MS = MINUTE_MS;

/** In-memory rate limits (design §11.3). Keys name the protected scope. */
export const RATE_LIMITS = {
  authStart: { limit: 10, windowMs: RATE_LIMIT_WINDOW_MS, scope: "ip" },
  authCallback: { limit: 10, windowMs: RATE_LIMIT_WINDOW_MS, scope: "ip" },
  join: { limit: 20, windowMs: RATE_LIMIT_WINDOW_MS, scope: "user" },
  /** Authenticated API traffic overall. */
  api: { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS, scope: "user" },
  adminMutation: { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS, scope: "user" },
} as const;

export type RateLimitName = keyof typeof RATE_LIMITS;
