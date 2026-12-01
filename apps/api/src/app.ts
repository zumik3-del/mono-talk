import { randomUUID } from "node:crypto";
import { Elysia, ValidationError } from "elysia";
import {
  ApiError,
  ERROR_HTTP_STATUS,
  ERROR_MESSAGES,
  REQUEST_ID_HEADER,
  type ApiErrorBody,
  type ErrorCode,
  type HealthResponse,
} from "@mono-talk/shared";
import type { ApiConfig } from "./config";
import type { DatabaseHandle } from "./db/client";
import { authRoutes, type AuthOverrides } from "./auth";
import { systemClock } from "./auth/clock";
import { createRequestAuthenticator } from "./auth/guard";
import { FixedWindowRateLimiter } from "./auth/rate-limit";
import { noopRevocationHook } from "./auth/revocation";
import { SessionService } from "./auth/sessions";
import { MUTATING_METHODS } from "./http/methods";
import { createLogger, type Logger } from "./logging";
import {
  assertProductionLiveKit,
  createLiveKitRevocationHook,
  createLiveKitService,
  createLiveKitWebhookVerifier,
  roomsRoutes,
  withLiveKitDeadlines,
  type LiveKitService,
  type RoomsOverrides,
} from "./rooms";

export interface AppDependencies {
  /** Reported by GET /healthz; injected so tests are deterministic. */
  readonly version: string;
  /** Process uptime in seconds. */
  readonly uptime: () => number;
  /** Open SQLite handle shared by the auth and rooms plugins. */
  readonly database: DatabaseHandle;
  /** Validated runtime configuration, including secrets the plugins need. */
  readonly config: ApiConfig;
  /**
   * Test seams for the auth plugin (Google boundary, clock, logger,
   * revocation). Production leaves this unset and the plugin builds defaults.
   */
  readonly auth?: AuthOverrides;
  /**
   * Test seams for the rooms plugin (LiveKit service and webhook verifier).
   * Production leaves this unset and the plugin builds the real adapters.
   */
  readonly rooms?: RoomsOverrides;
  /**
   * True when the process runs with NODE_ENV=production. Enables the
   * production guards (real LiveKit credentials and a real revocation hook).
   */
  readonly production?: boolean;
  /**
   * Exact request paths that may skip the global Origin check (default: none).
   *
   * This is the registration point for server-to-server callbacks such as
   * `POST /livekit/webhook` (#2782), which has no browser Origin and must
   * verify the LiveKit signature itself. Matching is exact — never a prefix —
   * so a plugin cannot widen the exemption by accident.
   */
  readonly csrfExemptPaths?: readonly string[];
  /**
   * Structured logger for the global error handler; defaults to a logger built
   * from `config.logLevel`. Tests inject a capturing one.
   */
  readonly logger?: Logger;
}

const deadlineWrappedLiveKit: unique symbol = Symbol("deadlineWrappedLiveKit");

type DeadlineWrappedLiveKit = LiveKitService & {
  readonly [deadlineWrappedLiveKit]?: boolean;
};

export function resolveLiveKitService(
  config: ApiConfig,
  rooms?: Pick<RoomsOverrides, "livekit" | "livekitDeadlines">,
): LiveKitService | null {
  const resolved =
    rooms?.livekit !== undefined ? rooms.livekit : createLiveKitService(config);
  if (resolved === null) {
    return null;
  }
  if ((resolved as DeadlineWrappedLiveKit)[deadlineWrappedLiveKit] === true) {
    return resolved;
  }
  const wrapped = withLiveKitDeadlines(resolved, rooms?.livekitDeadlines ?? {});
  Object.defineProperty(wrapped, deadlineWrappedLiveKit, { value: true });
  return wrapped;
}

/** Maps Elysia's framework error codes onto the shared contract. */
function toErrorCode(code: string | number): ErrorCode {
  if (typeof code === "number") {
    switch (code) {
      case 400:
        return "VALIDATION_FAILED";
      case 401:
        return "UNAUTHENTICATED";
      case 403:
        return "FORBIDDEN";
      case 404:
        return "NOT_FOUND";
      case 429:
        return "RATE_LIMITED";
      default:
        return "INTERNAL";
    }
  }

  switch (code) {
    case "VALIDATION":
    case "PARSE":
      return "VALIDATION_FAILED";
    case "NOT_FOUND":
      return "NOT_FOUND";
    default:
      return "INTERNAL";
  }
}

/**
 * Builds the HTTP app without listening, so tests and the server share one
 * definition.
 *
 * The auth and rooms plugins are registered here with their dependencies, so
 * feature tasks only edit their own directories.
 */
export function createApp(deps: AppDependencies) {
  const logger = deps.logger ?? createLogger(deps.config.logLevel);
  const csrfExemptPaths = new Set(deps.csrfExemptPaths ?? []);

  const clock = deps.auth?.clock ?? systemClock;
  // `rooms`-supplied values win even when null, so a test can disable LiveKit
  // explicitly while the config still carries keys.
  const livekit = resolveLiveKitService(deps.config, deps.rooms);
  const webhookVerifier =
    deps.rooms?.webhookVerifier !== undefined
      ? deps.rooms.webhookVerifier
      : createLiveKitWebhookVerifier(deps.config);
  const revocation =
    deps.auth?.revocation ??
    (livekit === null
      ? noopRevocationHook
      : createLiveKitRevocationHook({
          db: deps.database.db,
          livekit,
          logger,
        }));

  // The auth no-op hook must never be the production ejection path (§3.4).
  assertProductionLiveKit(deps.production ?? false, deps.config, revocation);

  // One session store and one rate-limit store for the whole process: the
  // guard, login/admin and rooms all share them instead of each building a
  // private copy, so a bucket or a session helper never diverges per plugin.
  const sessionService = new SessionService(
    deps.database.db,
    deps.config,
    clock,
  );
  const limiter = new FixedWindowRateLimiter(clock);
  const authenticate = createRequestAuthenticator({
    db: deps.database.db,
    config: deps.config,
    clock,
    sessionService,
    limiter,
  });

  return new Elysia({ name: "mono-talk-api" })
    .derive(({ set }) => {
      const requestId = randomUUID();
      set.headers[REQUEST_ID_HEADER] = requestId;
      return { requestId };
    })
    // CSRF layer for every mutating route, including plugin routes: the
    // Origin must equal APP_ORIGIN and a missing header is a mismatch. Only an
    // exact path in `csrfExemptPaths` is skipped (server-to-server callbacks).
    .onBeforeHandle({ as: "global" }, ({ request }) => {
      if (!MUTATING_METHODS.has(request.method)) {
        return;
      }
      if (csrfExemptPaths.has(new URL(request.url).pathname)) {
        return;
      }
      if (request.headers.get("origin") !== deps.config.appOrigin) {
        throw new ApiError("CSRF_ORIGIN_MISMATCH");
      }
    })
    // Registered before the feature plugins: a global handler added afterwards
    // does not reach routes that were already mounted.
    .onError(
      { as: "global" },
      ({ code, error, requestId, set }): ApiErrorBody => {
        // A parse error happens before `derive` runs, so the id can be absent.
        const id = requestId ?? randomUUID();
        const apiError = error instanceof ApiError ? error : undefined;
        // A response-schema mismatch is a server contract breach, not client
        // input: report it as INTERNAL instead of Elysia's default 400.
        const responseContractBreach =
          error instanceof ValidationError && error.type === "response";
        const errorCode =
          apiError?.code ??
          (responseContractBreach ? "INTERNAL" : toErrorCode(code));
        if (apiError === undefined && errorCode === "INTERNAL") {
          logger.error("api.unhandled_error", {
            requestId: id,
            error,
          });
        }
        set.status = apiError?.status ?? ERROR_HTTP_STATUS[errorCode];
        set.headers[REQUEST_ID_HEADER] = id;
        return {
          error: {
            code: errorCode,
            message: ERROR_MESSAGES[errorCode],
            requestId: id,
            ...(apiError?.details === undefined
              ? {}
              : { details: [...apiError.details] }),
          },
        };
      },
    )
    .use(
      authRoutes({
        db: deps.database.db,
        config: deps.config,
        ...(deps.auth ?? {}),
        revocation,
        authenticate,
        sessionService,
        limiter,
      }),
    )
    .use(
      roomsRoutes({
        db: deps.database.db,
        config: deps.config,
        authenticate,
        clock,
        livekit,
        webhookVerifier,
        logger,
        limiter,
      }),
    )
    .get(
      "/",
      (): { name: string; version: string } => ({
        name: "mono-talk-api",
        version: deps.version,
      }),
    )
    .get(
      "/healthz",
      (): HealthResponse => ({
        status: "ok",
        version: deps.version,
        uptime: Math.floor(deps.uptime()),
      }),
    );
}
