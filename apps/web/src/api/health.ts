import type { HealthResponse, ServiceStatus } from "@mono-talk/shared";

const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "/api";

const STATUSES: readonly ServiceStatus[] = ["ok", "degraded"];

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function parseHealthResponse(payload: unknown): HealthResponse {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("health response is not an object");
  }
  const record = payload as Record<string, unknown>;
  const status = record["status"];
  const version = record["version"];
  const uptime = record["uptime"];

  if (
    typeof status !== "string" ||
    !STATUSES.includes(status as ServiceStatus) ||
    typeof version !== "string" ||
    typeof uptime !== "number" ||
    !Number.isFinite(uptime)
  ) {
    throw new Error("health response has an unexpected shape");
  }

  return { status: status as ServiceStatus, version, uptime };
}

/** Calls GET /healthz through the /api proxy and validates the payload. */
export async function fetchHealth(
  signal?: AbortSignal,
): Promise<HealthResponse> {
  const response = await fetch(`${API_BASE_URL}/healthz`, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new ApiError(
      `health request failed with status ${response.status}`,
      response.status,
    );
  }
  return parseHealthResponse(await response.json());
}
