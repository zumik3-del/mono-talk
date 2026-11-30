import { randomUUID } from "node:crypto";
import { Elysia } from "elysia";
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
import { roomsRoutes } from "./rooms";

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
}

/** Methods that must carry a same-origin `Origin` header (design §6.4). */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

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
  return new Elysia({ name: "mono-talk-api" })
    .derive(({ set }) => {
      const requestId = randomUUID();
      set.headers[REQUEST_ID_HEADER] = requestId;
      return { requestId };
    })
    // CSRF layer for every mutating route, including plugin routes: the
    // Origin must equal APP_ORIGIN and a missing header is a mismatch.
    .onBeforeHandle({ as: "global" }, ({ request }) => {
      if (!MUTATING_METHODS.has(request.method)) {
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
        const errorCode = apiError?.code ?? toErrorCode(code);
        if (apiError === undefined && errorCode === "INTERNAL") {
          console.error(`[api] ${id} unhandled error`, error);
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
      }),
    )
    .use(roomsRoutes({ db: deps.database.db, config: deps.config }))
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
