import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { jwtVerify } from "jose";
import { LIVEKIT_TOKEN_TTL_MS } from "@mono-talk/shared";
import { loadConfig } from "../src/config";
import { users } from "../src/db/schema";
import { createLiveKitService } from "../src/rooms/livekit";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  login,
} from "./support/auth";
import {
  FakeLiveKit,
  createRoomAs,
  joinAs,
  joinBody,
  userByName,
} from "./support/rooms";

const API_KEY = "test-livekit-key";
const API_SECRET = "test-livekit-secret-0123456789abcdef";
const LIVEKIT_URL = "ws://livekit.invalid:7880";

function tokenConfig() {
  return loadConfig({
    NODE_ENV: "test",
    ADMIN_EMAIL: ADMIN_EMAIL,
    APP_ORIGIN: "http://localhost:5173",
    SESSION_IP_SALT: "test-salt",
    LIVEKIT_URL: LIVEKIT_URL,
    LIVEKIT_API_KEY: API_KEY,
    LIVEKIT_API_SECRET: API_SECRET,
  });
}

function videoGrant(payload: Record<string, unknown>): Record<string, unknown> {
  const video = payload.video;
  return typeof video === "object" && video !== null
    ? (video as Record<string, unknown>)
    : {};
}

function metadata(payload: Record<string, unknown>): Record<string, unknown> {
  if (typeof payload.metadata !== "string") {
    return {};
  }
  const parsed: unknown = JSON.parse(payload.metadata);
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

describe("LiveKit token claims", () => {
  test("the real AccessToken adapter mints identity, TTL, name/picture and a room grant", async () => {
    const service = createLiveKitService(tokenConfig());
    if (service === null) {
      throw new Error("adapter must exist when LiveKit is configured");
    }

    const before = Date.now();
    const minted = await service.mintToken({
      identity: "user-1",
      roomId: "room-1",
      name: "Alice Rider",
      pictureUrl: "https://example.com/alice.png",
      role: "owner",
    });
    const after = Date.now();

    const { payload } = await jwtVerify(
      minted.token,
      new TextEncoder().encode(API_SECRET),
      { issuer: API_KEY },
    );
    expect(payload.sub).toBe("user-1");
    expect(payload.name).toBe("Alice Rider");
    expect(payload.metadata).toBeString();
    expect(metadata(payload)).toEqual({
      name: "Alice Rider",
      pictureUrl: "https://example.com/alice.png",
      role: "owner",
    });

    const exp = payload.exp;
    const nbf = payload.nbf;
    expect(typeof exp).toBe("number");
    expect(typeof nbf).toBe("number");
    if (typeof exp !== "number" || typeof nbf !== "number") {
      throw new Error("token must carry nbf and exp");
    }
    // Bounded TTL: six hours, allowing only second-truncation drift.
    const ttlSeconds = LIVEKIT_TOKEN_TTL_MS / 1_000;
    expect(exp - nbf).toBeLessThanOrEqual(ttlSeconds);
    expect(exp - nbf).toBeGreaterThanOrEqual(ttlSeconds - 5);
    // The adapter reports exp from the signed token itself.
    expect(minted.expiresAt).toBe(exp * 1_000);
    // exp is relative to the real clock, not the injected test clock.
    expect(exp * 1_000).toBeGreaterThanOrEqual(
      before + LIVEKIT_TOKEN_TTL_MS - 2_000,
    );
    expect(exp * 1_000).toBeLessThanOrEqual(after + LIVEKIT_TOKEN_TTL_MS + 2_000);

    const grant = videoGrant(payload);
    expect(grant.roomJoin).toBe(true);
    expect(grant.room).toBe("room-1");
    expect(grant.canPublish).toBe(true);
    expect(grant.canSubscribe).toBe(true);
    // The manual-mute intent travels as a participant attribute (#2869).
    expect(grant.canUpdateOwnMetadata).toBe(true);
    // No data channels in v0.1 (design §7.2).
    expect(grant.canPublishData).toBe(false);
  });

  test("POST /join returns a real-adapter token whose room grant matches the room", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({
      rooms: { livekit },
      livekitEnv: {
        url: LIVEKIT_URL,
        apiKey: API_KEY,
        apiSecret: API_SECRET,
      },
    });
    try {
      const real = createLiveKitService(h.config);
      if (real === null) {
        throw new Error("adapter must exist when LiveKit is configured");
      }
      livekit.mintTokenOverride = (input) => real.mintToken(input);

      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const member = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (admin.cookie === null || member.cookie === null) {
        throw new Error("both logins must succeed");
      }
      const memberRow = userByName(h, "rider@example.com");
      if (memberRow === undefined) {
        throw new Error("member row must exist after login");
      }
      h.db
        .update(users)
        .set({
          name: "Alice Rider",
          pictureUrl: "https://example.com/alice.png",
        })
        .where(eq(users.id, memberRow.id))
        .run();

      const room = await createRoomAs(h, admin.cookie, "Ride");

      const memberJoin = await joinAs(h, member.cookie, room.id);
      expect(memberJoin.status).toBe(200);
      const memberBody = await joinBody(memberJoin);
      const memberPayload = (
        await jwtVerify(memberBody.token, new TextEncoder().encode(API_SECRET), {
          issuer: API_KEY,
        })
      ).payload;
      expect(memberPayload.sub).toBe(memberRow.id);
      expect(memberPayload.name).toBe("Alice Rider");
      expect(metadata(memberPayload).role).toBe("member");
      expect(metadata(memberPayload).pictureUrl).toBe(
        "https://example.com/alice.png",
      );
      const grant = videoGrant(memberPayload);
      expect(grant.room).toBe(room.id);
      expect(grant.roomJoin).toBe(true);
      // The join endpoint mints the same attribute-write grant (#2870).
      expect(grant.canUpdateOwnMetadata).toBe(true);
      // Still no data channels for a member token.
      expect(grant.canPublishData).toBe(false);
      expect(typeof memberPayload.exp).toBe("number");
      if (typeof memberPayload.exp !== "number") {
        throw new Error("token must carry exp");
      }
      expect(memberBody.expiresAt).toBe(
        new Date(memberPayload.exp * 1_000).toISOString(),
      );

      const ownerJoin = await joinAs(h, admin.cookie, room.id);
      expect(ownerJoin.status).toBe(200);
      const ownerBody = await joinBody(ownerJoin);
      const ownerPayload = (
        await jwtVerify(ownerBody.token, new TextEncoder().encode(API_SECRET), {
          issuer: API_KEY,
        })
      ).payload;
      expect(metadata(ownerPayload).role).toBe("owner");
      expect(videoGrant(ownerPayload).room).toBe(room.id);
    } finally {
      h.cleanup();
    }
  });
});
