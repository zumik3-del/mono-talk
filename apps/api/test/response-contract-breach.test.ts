import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import {
  ApiErrorBodySchema,
  ERROR_MESSAGES,
  JoinResponseSchema,
  REQUEST_ID_HEADER,
  type ApiErrorBody,
} from "@mono-talk/shared";
import type { MintedToken } from "../src/rooms/livekit";
import { createLogger } from "../src/logging";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  login,
  mutate,
} from "./support/auth";
import { FakeLiveKit } from "./support/rooms";

/**
 * The failure half of the response contract.
 *
 * `response-contract.test.ts` proves well-formed responses match the shared
 * schemas; this suite proves the opposite direction: when a handler returns a
 * shape that violates its registered response schema, the breach is a server
 * fault and must surface as 500 INTERNAL through the shared error envelope —
 * never as Elysia's default 400 (which would blame the client), and never as a
 * partial success payload.
 *
 * The breach is injected through the LiveKit seam: `POST /rooms/:roomId/join`
 * returns `minted.token` verbatim, so a stub that mints a non-string token
 * makes the real route emit `{ token: 42, ... }`, which `JoinResponseSchema`
 * rejects.
 */

describe("response contract breaches", () => {
  test("an invalid response shape yields 500 INTERNAL with a request id and no payload", async () => {
    const lines: string[] = [];
    const logger = createLogger("error", (line) => {
      lines.push(line);
    });
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit }, logger });
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (member.cookie === null) {
        throw new Error("login must succeed");
      }

      const created = await mutate(h, "/rooms", {
        method: "POST",
        cookie: member.cookie,
        body: { name: "Breach ride" },
      });
      expect(created.status).toBe(201);
      const room = (await created.json()) as { id: string };

      // Mistyped field from the stub: `token` is a number, the schema wants a
      // string. The route itself is untouched production code.
      livekit.mintTokenOverride = async () =>
        ({ token: 42, expiresAt: Date.now() }) as unknown as MintedToken;

      const response = await mutate(h, `/rooms/${room.id}/join`, {
        method: "POST",
        cookie: member.cookie,
      });

      expect(response.status).toBe(500);
      const body = (await response.json()) as ApiErrorBody;

      // The shared INTERNAL envelope, validated against its own schema.
      expect([...Value.Errors(ApiErrorBodySchema, body)]).toEqual([]);
      expect(Value.Check(ApiErrorBodySchema, body)).toBe(true);
      expect(body.error.code).toBe("INTERNAL");
      expect(body.error.message).toBe(ERROR_MESSAGES.INTERNAL);
      expect(body.error.requestId.length).toBeGreaterThan(0);
      expect(response.headers.get(REQUEST_ID_HEADER)).toBe(
        body.error.requestId,
      );

      // No partial payload and no client-input details leak into the envelope.
      expect(Object.keys(body)).toEqual(["error"]);
      expect(Object.keys(body.error).sort()).toEqual([
        "code",
        "message",
        "requestId",
      ]);
      expect(body.error.details).toBeUndefined();

      // A breach is logged as an unhandled server error against the request id.
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
      expect(record["level"]).toBe("error");
      expect(record["msg"]).toBe("api.unhandled_error");
      expect(record["requestId"]).toBe(body.error.requestId);
    } finally {
      h.cleanup();
    }
  });

  test("a valid response through the same route still passes", async () => {
    const h = createHarness({ rooms: { livekit: new FakeLiveKit() } });
    try {
      allow(h, ADMIN_EMAIL);
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("login must succeed");
      }

      const created = await mutate(h, "/rooms", {
        method: "POST",
        cookie: admin.cookie,
        body: { name: "Happy ride" },
      });
      expect(created.status).toBe(201);
      const room = (await created.json()) as { id: string };

      const response = await mutate(h, `/rooms/${room.id}/join`, {
        method: "POST",
        cookie: admin.cookie,
      });

      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect([...Value.Errors(JoinResponseSchema, body)]).toEqual([]);
      expect(Value.Check(JoinResponseSchema, body)).toBe(true);
      expect((body as { token: string }).token).toBe("fake-livekit-token");
      expect(
        response.headers.get(REQUEST_ID_HEADER)?.length ?? 0,
      ).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }
  });
});
