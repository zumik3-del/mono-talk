import { describe, expect, spyOn, test } from "bun:test";
import {
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMITS,
  type RoomSummary,
} from "@mono-talk/shared";
import { FixedWindowRateLimiter } from "../src/auth/rate-limit";
import { SessionService } from "../src/auth/sessions";
import {
  ADMIN_EMAIL,
  DEV_LOGIN_EMAIL,
  DEV_LOGIN_PASSWORD,
  allow,
  createHarness,
  errorCode,
  getWithSession,
  login,
  postDevLogin,
  type Harness,
} from "./support/auth";
import { FakeLiveKit, createRoomAs, joinAs, userByName } from "./support/rooms";

/** The test-only dev login enables the `login` path through the auth plugin. */
const DEV_LOGIN = { email: DEV_LOGIN_EMAIL, password: DEV_LOGIN_PASSWORD };

function devHarness(): Harness {
  return createHarness({
    devLogin: DEV_LOGIN,
    rooms: { livekit: new FakeLiveKit() },
  });
}

function userId(h: Harness, email: string): string {
  const row = userByName(h, email);
  if (row === undefined) {
    throw new Error(`${email} must have a user row after login`);
  }
  return row.id;
}

describe("one shared store per process", () => {
  test("login, rooms and admin call paths all use the same limiter and SessionService", async () => {
    const h = devHarness();
    const limiterSpy = spyOn(FixedWindowRateLimiter.prototype, "hit");
    const createSpy = spyOn(SessionService.prototype, "create");
    const cookieSpy = spyOn(SessionService.prototype, "cookie");
    const authenticateSpy = spyOn(SessionService.prototype, "authenticate");
    try {
      allow(h, DEV_LOGIN_EMAIL);
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("admin login must succeed");
      }
      const room = await createRoomAs(h, admin.cookie, "Ride");

      // Login path: the auth plugin records the hit and creates the session.
      const devLogin = await postDevLogin(h, { ip: "198.51.100.7" });
      expect(devLogin.status).toBe(204);

      const rider = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (rider.cookie === null) {
        throw new Error("rider login must succeed");
      }

      // Rooms path: the shared authenticator's `api` hit, then the join rule.
      expect((await getWithSession(h, "/rooms", rider.cookie)).status).toBe(200);
      expect((await joinAs(h, rider.cookie, room.id)).status).toBe(200);

      // Admin path: same authenticator, same limiter.
      expect((await getWithSession(h, "/admin/users", admin.cookie)).status).toBe(
        200,
      );

      // The login path creates and serialises a session, the guard paths
      // validate one: every receiver must be the same SessionService.
      expect(createSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(cookieSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(authenticateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(limiterSpy.mock.calls.length).toBeGreaterThanOrEqual(4);

      // Exactly one instance served every path: a private per-plugin copy
      // would show up as several distinct receivers.
      expect(
        countInstances([
          ...createSpy.mock.contexts,
          ...cookieSpy.mock.contexts,
          ...authenticateSpy.mock.contexts,
        ]),
      ).toBe(1);
      expect(countInstances(limiterSpy.mock.contexts)).toBe(1);
    } finally {
      limiterSpy.mockRestore();
      createSpy.mockRestore();
      cookieSpy.mockRestore();
      authenticateSpy.mockRestore();
      h.cleanup();
    }
  });

  test("the login api bucket and the authenticated api bucket are one counter", async () => {
    const h = devHarness();
    try {
      allow(h, DEV_LOGIN_EMAIL);
      allow(h, "rider@example.com");
      const rider = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (rider.cookie === null) {
        throw new Error("rider login must succeed");
      }
      const riderId = userId(h, "rider@example.com");

      // Both paths share one `api` bucket keyed by subject: the guard keys it
      // by user id, the dev login by the trusted client address. Feeding the
      // user id as that address makes both paths hit the same counter.
      const fromRooms = Math.floor(RATE_LIMITS.api.limit / 2);
      const fromLogin = RATE_LIMITS.api.limit - fromRooms;
      for (let index = 0; index < fromRooms; index += 1) {
        expect((await getWithSession(h, "/rooms", rider.cookie)).status).toBe(
          200,
        );
      }
      for (let index = 0; index < fromLogin; index += 1) {
        const devLogin = await postDevLogin(h, { ip: riderId });
        expect(devLogin.status).toBe(204);
      }

      // The bucket is now spent: rooms and an admin route are refused by the
      // same limiter before any route logic runs.
      const roomsResponse = await getWithSession(h, "/rooms", rider.cookie);
      expect(roomsResponse.status).toBe(429);
      expect(await errorCode(roomsResponse)).toBe("RATE_LIMITED");
      expect(Number(roomsResponse.headers.get("retry-after"))).toBeGreaterThan(
        0,
      );

      const adminResponse = await getWithSession(
        h,
        "/admin/users",
        rider.cookie,
      );
      expect(adminResponse.status).toBe(429);
      expect(await errorCode(adminResponse)).toBe("RATE_LIMITED");

      // A new window restores both paths.
      h.clock.advance(RATE_LIMIT_WINDOW_MS);
      const afterWindow = await getWithSession(h, "/rooms", rider.cookie);
      expect(afterWindow.status).toBe(200);
      expect((await afterWindow.json()) as RoomSummary[]).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});

function countInstances(contexts: readonly unknown[]): number {
  return new Set(contexts).size;
}
