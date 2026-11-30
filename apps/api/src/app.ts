import { Elysia } from "elysia";
import type { ApiErrorBody, HealthResponse } from "@mono-talk/shared";

export interface AppDependencies {
  /** Reported by GET /healthz; injected so tests are deterministic. */
  readonly version: string;
  /** Process uptime in seconds. */
  readonly uptime: () => number;
}

/**
 * Builds the HTTP app without listening, so tests and the server share one
 * definition.
 *
 * TODO(auth): Google OAuth + sessions.
 * TODO(rooms): room CRUD.
 * TODO(livekit): token issuance and room callbacks.
 */
export function createApp(deps: AppDependencies) {
  return new Elysia({ name: "mono-talk-api" })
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
    )
    .onError(
      ({ code }): ApiErrorBody => ({
        error: code === "NOT_FOUND" ? "not_found" : "internal_error",
      }),
    );
}
