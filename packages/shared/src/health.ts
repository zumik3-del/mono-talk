/** Overall service status reported by the health endpoint. */
export type ServiceStatus = "ok" | "degraded";

/** Body of `GET /healthz`. */
export interface HealthResponse {
  status: ServiceStatus;
  /** Application version taken from apps/api/package.json. */
  version: string;
  /** Process uptime in whole seconds. */
  uptime: number;
}

/** Body returned for every handled error (wired up with the first routes). */
export interface ApiErrorBody {
  error: string;
}

/**
 * TODO(auth): participant identity returned once Google OAuth and sessions
 * land. No implementation exists yet.
 */
export interface ParticipantIdentity {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}
