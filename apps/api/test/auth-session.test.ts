import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_RENEW_INTERVAL_MS,
  SESSION_SLIDING_TTL_MS,
  type MeResponse,
} from "@mono-talk/shared";
import { eq } from "drizzle-orm";
import { sessions, users } from "../src/db/schema";
import {
  TEST_IP,
  TEST_SALT,
  allow,
  cookieValue,
  createHarness,
  disallow,
  errorCode,
  getWithSession,
  login,
  setCookies,
} from "./support/auth";

const DAY_MS = 24 * 60 * 60 * 1_000;

function sessionCookie(response: Response): string | undefined {
  return setCookies(response).find((cookie) =>
    cookie.startsWith("__Host-mt_session="),
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("session lifecycle", () => {
  test("login stores only the token hash and a salted IP hash, with a 30-day cookie", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const token = result.sessionCookie;
      expect(token).not.toBeNull();

      const row = h.db.select().from(sessions).all()[0];
      expect(row?.id).toBe(sha256(token ?? ""));
      expect(row?.id).not.toBe(token);
      expect(JSON.stringify(row)).not.toContain(token ?? "missing-token");
      expect(row?.ipHash).toBe(sha256(`${TEST_IP}${TEST_SALT}`));
      expect(JSON.stringify(row)).not.toContain(TEST_IP);
      expect(row?.userAgent).toBeNull();

      const cookie = sessionCookie(result.response);
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain(
        `Max-Age=${Math.floor(SESSION_SLIDING_TTL_MS / 1_000)}`,
      );
      expect(cookie).not.toContain("Domain=");
    } finally {
      h.cleanup();
    }
  });

  test("sliding renewal happens only after the one-hour interval", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const original = h.db.select().from(sessions).all()[0];

      // Exactly one hour later: no write, no renewed cookie.
      h.clock.advance(SESSION_RENEW_INTERVAL_MS);
      const boundary = await getWithSession(h, "/me", result.cookie);
      expect(boundary.status).toBe(200);
      expect(sessionCookie(boundary)).toBeUndefined();
      let row = h.db.select().from(sessions).all()[0];
      expect(row?.lastSeenAt.getTime()).toBe(original?.lastSeenAt.getTime());
      expect(row?.expiresAt.getTime()).toBe(original?.expiresAt.getTime());

      // One millisecond past the interval: one write and a refreshed cookie.
      h.clock.advance(1);
      const renewed = await getWithSession(h, "/me", result.cookie);
      expect(renewed.status).toBe(200);
      const refreshed = cookieValue(
        setCookies(renewed),
        "__Host-mt_session",
      );
      expect(refreshed).toBe(result.sessionCookie);
      expect(sessionCookie(renewed)).toContain(
        `Max-Age=${Math.floor(SESSION_SLIDING_TTL_MS / 1_000)}`,
      );
      row = h.db.select().from(sessions).all()[0];
      expect(row?.lastSeenAt.getTime()).toBe(h.clock.now());
      expect(row?.expiresAt.getTime()).toBe(
        h.clock.now() + SESSION_SLIDING_TTL_MS,
      );
      // The absolute cap is untouched by sliding renewal.
      expect(row?.absoluteExpiresAt.getTime()).toBe(
        original?.absoluteExpiresAt.getTime(),
      );

      // Below the interval again: no second write.
      h.clock.advance(SESSION_RENEW_INTERVAL_MS - 1);
      const quiet = await getWithSession(h, "/me", result.cookie);
      expect(quiet.status).toBe(200);
      expect(sessionCookie(quiet)).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test("the 90-day absolute cap wins over sliding renewal", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const created = h.db.select().from(sessions).all()[0];

      // Simulate a session kept alive by hourly use until two days before the
      // cap, then let a renewal clamp expires_at to the cap.
      h.clock.advance(SESSION_ABSOLUTE_TTL_MS - 2 * DAY_MS);
      h.db
        .update(sessions)
        .set({
          lastSeenAt: new Date(h.clock.now() - 2 * 60 * 60 * 1_000),
          expiresAt: new Date(h.clock.now() + SESSION_SLIDING_TTL_MS),
        })
        .run();
      const nearCap = await getWithSession(h, "/me", result.cookie);
      expect(nearCap.status).toBe(200);
      let row = h.db.select().from(sessions).all()[0];
      expect(row?.expiresAt.getTime()).toBe(
        created?.absoluteExpiresAt.getTime(),
      );
      expect(sessionCookie(nearCap)).toContain(`Max-Age=${2 * 24 * 60 * 60}`);

      // The cap itself is still valid (strictly greater comparison) ...
      h.clock.advance(2 * DAY_MS);
      const atCap = await getWithSession(h, "/me", result.cookie);
      expect(atCap.status).toBe(200);

      // ... and one millisecond later the row is deleted.
      h.clock.advance(1);
      const expired = await getWithSession(h, "/me", result.cookie);
      expect(expired.status).toBe(401);
      expect(await errorCode(expired)).toBe("UNAUTHENTICATED");
      expect(sessionCookie(expired)).toContain("Max-Age=0");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a 30-day idle expiry deletes the row and clears the cookie", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      h.clock.advance(SESSION_SLIDING_TTL_MS + 1);
      const expired = await getWithSession(h, "/me", result.cookie);
      expect(expired.status).toBe(401);
      expect(sessionCookie(expired)).toContain("Max-Age=0");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a revoked row is rejected and deleted on the next request", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      h.db
        .update(sessions)
        .set({ revokedAt: new Date(h.clock.now()) })
        .run();

      const rejected = await getWithSession(h, "/me", result.cookie);
      expect(rejected.status).toBe(401);
      expect(await errorCode(rejected)).toBe("UNAUTHENTICATED");
      expect(sessionCookie(rejected)).toContain("Max-Age=0");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("an unknown token is rejected without a session row", async () => {
    const h = createHarness();
    try {
      const response = await getWithSession(
        h,
        "/me",
        "__Host-mt_session=not-a-real-token",
      );
      expect(response.status).toBe(401);
      expect(sessionCookie(response)).toContain("Max-Age=0");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("allowlist removal returns 403 on the next request, deletes the session and clears the cookie", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      disallow(h, "rider@example.com");

      const me = await getWithSession(h, "/me", result.cookie);
      expect(me.status).toBe(403);
      expect(await errorCode(me)).toBe("NOT_ALLOWED");
      expect(sessionCookie(me)).toContain("Max-Age=0");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      // The user row survives: the allowlist is the authority, not the row.
      expect(h.db.select().from(users).all()).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("logout only deletes the presented session, leaving other devices signed in", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const first = await login(h, "rider@example.com");
      const second = await login(h, "rider@example.com");
      const response = await h.app.handle(
        new Request(`${h.config.appOrigin}/auth/logout`, {
          method: "POST",
          headers: {
            origin: h.config.appOrigin,
            cookie: first.cookie ?? "",
          },
        }),
      );
      expect(response.status).toBe(204);
      expect(h.db.select().from(sessions).all()).toHaveLength(1);
      expect((await getWithSession(h, "/me", first.cookie)).status).toBe(
        401,
      );
      expect((await getWithSession(h, "/me", second.cookie)).status).toBe(
        200,
      );
    } finally {
      h.cleanup();
    }
  });

  test("renewal updates last_seen_at exactly once per interval", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const start = h.db.select().from(sessions).all()[0];
      h.clock.advance(2 * SESSION_RENEW_INTERVAL_MS);
      await getWithSession(h, "/me", result.cookie);
      const renewedAt = h.db.select().from(sessions).all()[0];
      expect(renewedAt?.lastSeenAt.getTime()).toBe(h.clock.now());
      expect(renewedAt?.expiresAt.getTime()).toBeGreaterThan(
        start?.expiresAt.getTime() ?? 0,
      );

      // A row updated at the same instant is not rewritten by another request.
      await getWithSession(h, "/me", result.cookie);
      const unchanged = h.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, renewedAt?.id ?? ""))
        .get();
      expect(unchanged?.lastSeenAt.getTime()).toBe(renewedAt?.lastSeenAt.getTime());
    } finally {
      h.cleanup();
    }
  });

  test("GET /me reports the sliding and absolute expiries", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const me = await getWithSession(h, "/me", result.cookie);
      const body = (await me.json()) as MeResponse;
      expect(body.session.expiresAt).toBe(
        new Date(h.clock.now() + SESSION_SLIDING_TTL_MS).toISOString(),
      );
      expect(body.session.absoluteExpiresAt).toBe(
        new Date(h.clock.now() + SESSION_ABSOLUTE_TTL_MS).toISOString(),
      );
    } finally {
      h.cleanup();
    }
  });
});
