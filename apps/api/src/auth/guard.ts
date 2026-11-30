import {
  ApiError,
  RATE_LIMITS,
  SESSION_COOKIE_NAME,
} from "@mono-talk/shared";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { ApiConfig } from "../config";
import type * as schema from "../db/schema";
import { clearCookie, readCookie } from "./cookies";
import { FixedWindowRateLimiter } from "./rate-limit";
import { SessionService, type AuthenticatedRequest } from "./sessions";
import type { Clock } from "./clock";

/** Header bag shared with Elysia's mutable `set.headers`. */
export type HeaderBag = Record<string, string | number>;

/**
 * Validates a session cookie and the allowlist for one request (design §6.2).
 *
 * Extracted from the auth plugin so the rooms plugin can reuse the exact same
 * session + allowlist checks without copying them. Throws the shared
 * `ApiError`s (`UNAUTHENTICATED` / `NOT_ALLOWED`) that app.ts renders as the
 * §5.1 envelope, and applies the overall per-user API rate limit.
 */
export type RequestAuthenticator = (
  request: Request,
  headers: HeaderBag,
) => AuthenticatedRequest;

export interface RequestAuthenticatorDependencies {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly config: ApiConfig;
  readonly clock: Clock;
  /**
   * Shared session store. app.ts passes the same instance used by login,
   * admin and rooms; when omitted (direct guard tests) one is built here.
   */
  readonly sessionService?: SessionService;
  /**
   * Shared rate-limit store. app.ts passes the same instance used by the auth
   * and rooms plugins, so the `api` bucket is truly global; when omitted one
   * is built here.
   */
  readonly limiter?: FixedWindowRateLimiter;
}

/** Builds one authenticator instance; share it across plugins so the `api` rate-limit bucket is shared too. */
export function createRequestAuthenticator(
  deps: RequestAuthenticatorDependencies,
): RequestAuthenticator {
  const sessionService =
    deps.sessionService ??
    new SessionService(deps.db, deps.config, deps.clock);
  const limiter = deps.limiter ?? new FixedWindowRateLimiter(deps.clock);

  return (request, headers) => {
    const token = readCookie(
      request.headers.get("cookie"),
      SESSION_COOKIE_NAME,
    );
    const result = sessionService.authenticate(token);

    switch (result.kind) {
      case "missing":
        throw new ApiError("UNAUTHENTICATED");
      case "invalid":
        headers["set-cookie"] = clearCookie(SESSION_COOKIE_NAME);
        throw new ApiError("UNAUTHENTICATED");
      case "not_allowed":
        headers["set-cookie"] = clearCookie(SESSION_COOKIE_NAME);
        throw new ApiError("NOT_ALLOWED");
      case "ok": {
        const limit = limiter.hit(
          "api",
          result.user.id,
          RATE_LIMITS.api,
        );
        if (!limit.allowed) {
          headers["retry-after"] = String(limit.retryAfterSeconds);
          throw new ApiError("RATE_LIMITED");
        }
        if (result.renewalCookie !== null) {
          headers["set-cookie"] = result.renewalCookie;
        }
        return { user: result.user, session: result.session };
      }
    }
  };
}
