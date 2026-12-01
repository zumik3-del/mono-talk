import { describe, expect, test } from "bun:test";
import { type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  AdminAllowlistEntrySchema,
  ApiErrorBodySchema,
  CreateRoomRequestSchema,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  HealthResponseSchema,
  JoinResponseSchema,
  LIVEKIT_TOKEN_TTL_MS,
  MAX_PARTICIPANTS,
  MeResponseSchema,
  OAUTH_STATE_TTL_MS,
  RATE_LIMITS,
  ROOM_NAME_MAX_LENGTH,
  RoomSummarySchema,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_RENEW_INTERVAL_MS,
  SESSION_SLIDING_TTL_MS,
  isErrorCode,
  type AdminAllowlistEntry,
  type CreateRoomRequest,
  type JoinResponse,
  type MeResponse,
  type RoomSummary,
} from "@mono-talk/shared";

function expectValid(schema: TSchema, value: unknown): void {
  const errors = [...Value.Errors(schema, value)].map((error) => ({
    path: error.path,
    message: error.message,
  }));
  expect(errors).toEqual([]);
  expect(Value.Check(schema, value)).toBe(true);
}

const ROOM: RoomSummary = {
  id: "01JBROOM000000000000000000",
  name: "Sunday ride",
  kind: "event",
  ownerUserId: "01JBUSER000000000000000000",
  memberCount: 3,
  activeCount: null,
  isMember: true,
  closedAt: null,
};

const ME: MeResponse = {
  user: {
    id: "01JBUSER000000000000000000",
    email: "rider@example.com",
    name: "Rider",
    pictureUrl: null,
    isAdmin: false,
  },
  session: {
    expiresAt: "2026-12-30T10:00:00.000Z",
    absoluteExpiresAt: "2027-02-28T10:00:00.000Z",
  },
};

const JOIN: JoinResponse = {
  token: "header.payload.signature",
  url: "wss://app.example.com",
  expiresAt: "2026-11-30T16:00:00.000Z",
  room: ROOM,
  participants: [
    {
      identity: "01JBUSER000000000000000000",
      name: "Rider",
      pictureUrl: null,
      isSpeaking: false,
    },
  ],
};

const ALLOWLIST_ENTRY: AdminAllowlistEntry = {
  email: "rider@example.com",
  source: "admin",
  addedBy: { id: "01JBUSER000000000000000000", name: "Admin" },
  createdAt: "2026-11-30T10:00:00.000Z",
  userId: null,
  lastLoginAt: null,
};

describe("shared TypeBox contract", () => {
  test("accepts the documented response shapes", () => {
    expectValid(MeResponseSchema, ME);
    expectValid(RoomSummarySchema, ROOM);
    expectValid(JoinResponseSchema, JOIN);
    expectValid(AdminAllowlistEntrySchema, ALLOWLIST_ENTRY);
    expectValid(HealthResponseSchema, {
      status: "ok",
      version: "0.1.0",
      uptime: 42,
    });
  });

  test("accepts a valid create-room request and rejects the boundaries", () => {
    expectValid(CreateRoomRequestSchema, { name: "Sunday ride" });
    expectValid(CreateRoomRequestSchema, {
      name: "x".repeat(ROOM_NAME_MAX_LENGTH),
    });

    const valid: CreateRoomRequest = { name: "Ride" };
    expect(Value.Check(CreateRoomRequestSchema, valid)).toBe(true);
    expect(
      Value.Check(CreateRoomRequestSchema, { name: "" }),
    ).toBe(false);
    expect(
      Value.Check(CreateRoomRequestSchema, {
        name: "x".repeat(ROOM_NAME_MAX_LENGTH + 1),
      }),
    ).toBe(false);
  });

  test("rejects responses with missing or mistyped fields", () => {
    const meWithoutSession = { user: ME.user };
    expect(Value.Check(MeResponseSchema, meWithoutSession)).toBe(false);
    expect(
      Value.Check(RoomSummarySchema, { ...ROOM, activeCount: "3" }),
    ).toBe(false);

    const joinWithoutParticipants = {
      token: JOIN.token,
      url: JOIN.url,
      expiresAt: JOIN.expiresAt,
      room: JOIN.room,
    };
    expect(Value.Check(JoinResponseSchema, joinWithoutParticipants)).toBe(
      false,
    );
    expect(
      Value.Check(JoinResponseSchema, {
        ...JOIN,
        participants: [{ identity: "x", name: "x", pictureUrl: null }],
      }),
    ).toBe(false);
    expect(
      Value.Check(AdminAllowlistEntrySchema, {
        ...ALLOWLIST_ENTRY,
        source: "owner",
      }),
    ).toBe(false);
  });

  test("accepts only known error codes in the error envelope", () => {
    expectValid(ApiErrorBodySchema, {
      error: {
        code: "ROOM_FULL",
        message: "Room is full",
        requestId: "01JBREQUEST00000000000000",
      },
    });
    expectValid(ApiErrorBodySchema, {
      error: {
        code: "VALIDATION_FAILED",
        message: "Request validation failed",
        requestId: "01JBREQUEST00000000000000",
        details: [{ path: "/name", message: "must not be empty" }],
      },
    });
    expect(
      Value.Check(ApiErrorBodySchema, {
        error: {
          code: "NOPE",
          message: "unknown",
          requestId: "01JBREQUEST00000000000000",
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(ApiErrorBodySchema, {
        error: { code: "INTERNAL", message: "boom" },
      }),
    ).toBe(false);
  });
});

describe("shared constants and error metadata", () => {
  test("match the design's limits and lifetimes", () => {
    expect(MAX_PARTICIPANTS).toBe(15);
    expect(ROOM_NAME_MAX_LENGTH).toBe(40);
    expect(SESSION_SLIDING_TTL_MS).toBe(30 * 24 * 60 * 60 * 1_000);
    expect(SESSION_ABSOLUTE_TTL_MS).toBe(90 * 24 * 60 * 60 * 1_000);
    expect(SESSION_RENEW_INTERVAL_MS).toBe(60 * 60 * 1_000);
    expect(OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1_000);
    expect(LIVEKIT_TOKEN_TTL_MS).toBe(6 * 60 * 60 * 1_000);

    expect(RATE_LIMITS).toEqual({
      authStart: { limit: 10, windowMs: 60_000, scope: "ip" },
      authCallback: { limit: 10, windowMs: 60_000, scope: "ip" },
      join: { limit: 20, windowMs: 60_000, scope: "user" },
      api: { limit: 120, windowMs: 60_000, scope: "user" },
      adminMutation: { limit: 30, windowMs: 60_000, scope: "user" },
    });
  });

  test("map every error code to the documented HTTP status", () => {
    expect(Object.keys(ERROR_HTTP_STATUS).sort()).toEqual(
      [...ERROR_CODES].sort(),
    );
    expect(ERROR_HTTP_STATUS).toEqual({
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
    });
    expect(isErrorCode("ROOM_FULL")).toBe(true);
    expect(isErrorCode("NOPE")).toBe(false);
    expect(isErrorCode(null)).toBe(false);
  });
});
