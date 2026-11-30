import { Type, type Static } from "@sinclair/typebox";

/**
 * Machine-readable error codes from design §5.1.
 *
 * The client renders from `code` through i18n and never shows `message`; an
 * unknown code falls back to `INTERNAL`.
 */
export const ERROR_CODES = [
  "VALIDATION_FAILED",
  "UNAUTHENTICATED",
  "NOT_ALLOWED",
  "CSRF_ORIGIN_MISMATCH",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "ROOM_FULL",
  "ROOM_CLOSED",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** HTTP status carried by each error code (design §5.1). */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  NOT_ALLOWED: 403,
  CSRF_ORIGIN_MISMATCH: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ROOM_FULL: 409,
  ROOM_CLOSED: 409,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 503,
  INTERNAL: 500,
};

/** Default English message for logs; the client localizes `code` instead. */
export const ERROR_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  VALIDATION_FAILED: "Request validation failed",
  UNAUTHENTICATED: "Authentication required",
  NOT_ALLOWED: "Email is not allowlisted",
  CSRF_ORIGIN_MISMATCH: "Request origin is not allowed",
  FORBIDDEN: "Action is not permitted",
  NOT_FOUND: "Resource not found",
  CONFLICT: "Resource conflict",
  ROOM_FULL: "Room is full",
  ROOM_CLOSED: "Room is closed",
  RATE_LIMITED: "Too many requests",
  UPSTREAM_UNAVAILABLE: "Voice server is unavailable",
  INTERNAL: "Internal error",
};

/** Per-field validation detail attached to `VALIDATION_FAILED`. */
export const ApiErrorDetailSchema = Type.Object(
  {
    path: Type.String(),
    message: Type.String(),
  },
  { additionalProperties: false },
);

export type ApiErrorDetail = Static<typeof ApiErrorDetailSchema>;

const ErrorCodeSchema = Type.Union(
  ERROR_CODES.map((code) => Type.Literal(code)),
);

/** Body returned for every handled error (design §5.1). */
export const ApiErrorBodySchema = Type.Object(
  {
    error: Type.Object(
      {
        code: ErrorCodeSchema,
        message: Type.String(),
        requestId: Type.String({ minLength: 1 }),
        details: Type.Optional(Type.Array(ApiErrorDetailSchema)),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type ApiErrorBody = Static<typeof ApiErrorBodySchema>;

/**
 * Typed error thrown by route handlers.
 *
 * The API's `onError` converts it into the §5.1 envelope with the code's
 * documented HTTP status, so feature plugins never duplicate the mapping.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: readonly ApiErrorDetail[] | undefined;

  constructor(code: ErrorCode, details?: readonly ApiErrorDetail[]) {
    super(ERROR_MESSAGES[code]);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_HTTP_STATUS[code];
    this.details = details;
  }
}

/** Narrows an unknown string to a known error code. */
export function isErrorCode(value: unknown): value is ErrorCode {
  return (
    typeof value === "string" &&
    (ERROR_CODES as readonly string[]).includes(value)
  );
}
