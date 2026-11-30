import type { ErrorCode } from "@mono-talk/shared";

const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "/api";

/**
 * Error thrown for a non-2xx API response.
 *
 * `code` is the machine-readable error from the §5.1 envelope; the UI renders
 * it through i18n and never shows the server message.
 */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: ErrorCode | null;

  constructor(message: string, status: number, code: ErrorCode | null) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

/**
 * A 401/403 means the session behind the cookie is gone or revoked: retrying
 * with the same credentials cannot succeed, so callers stop and ask to sign in
 * again instead of looping.
 */
export function isAuthFailure(error: unknown): error is ApiRequestError {
  return (
    error instanceof ApiRequestError &&
    (error.status === 401 || error.status === 403)
  );
}

/**
 * Existing error code to render for an auth failure.
 *
 * The API envelope normally carries one (`UNAUTHENTICATED`, `NOT_ALLOWED`,
 * `FORBIDDEN`); a proxy or HTML error page has none, so fall back to the code
 * whose documented status matches.
 */
export function authFailureCode(error: ApiRequestError): ErrorCode {
  if (error.code !== null) {
    return error.code;
  }
  return error.status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN";
}

interface ErrorEnvelope {
  readonly error?: { readonly code?: unknown };
}

function readErrorCode(payload: unknown): ErrorCode | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const envelope = payload as ErrorEnvelope;
  const code = envelope.error?.code;
  return typeof code === "string" ? (code as ErrorCode) : null;
}

/**
 * Fetch wrapper for the same-origin `/api` surface.
 *
 * Cookies are sent automatically (`same-origin`), and the browser attaches the
 * Origin header to mutating requests, which the API's CSRF check requires.
 */
export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    credentials: "same-origin",
    headers,
  });

  if (!response.ok) {
    let code: ErrorCode | null = null;
    try {
      code = readErrorCode(await response.json());
    } catch {
      // A proxy or HTML error page is not the API envelope.
    }
    throw new ApiRequestError(
      `request failed with status ${response.status}`,
      response.status,
      code,
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}
