import { describe, expect, test } from "bun:test";
import {
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMITS,
  type ApiErrorBody,
} from "@mono-talk/shared";
import { allowedEmails, sessions, users } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  errorCode,
  getWithSession,
  login,
  mutate,
  startLogin,
  type Harness,
} from "./support/auth";

const FOREIGN_ORIGIN = "https://evil.example";

async function loginAdminAndMember(
  h: Harness,
): Promise<{ admin: string; member: string }> {
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  const member = await login(h, "rider@example.com", { sub: "sub-rider" });
  if (admin.cookie === null || member.cookie === null) {
    throw new Error("both logins must succeed");
  }
  return { admin: admin.cookie, member: member.cookie };
}

describe("CSRF Origin enforcement on mutating routes", () => {
  test("logout refuses a missing or foreign Origin and keeps the session", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com");

      for (const origin of [null, FOREIGN_ORIGIN, `${h.config.appOrigin}/`]) {
        const response = await mutate(h, "/auth/logout", {
          method: "POST",
          cookie: member.cookie,
          origin,
        });
        expect(response.status).toBe(403);
        expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
        expect(h.db.select().from(sessions).all()).toHaveLength(1);
      }

      // Even without any credentials the CSRF layer answers before auth.
      const anonymous = await mutate(h, "/auth/logout", {
        method: "POST",
        origin: null,
      });
      expect(anonymous.status).toBe(403);
      expect(await errorCode(anonymous)).toBe("CSRF_ORIGIN_MISMATCH");

      const sameOrigin = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: member.cookie,
      });
      expect(sameOrigin.status).toBe(204);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("every admin mutation refuses a missing or foreign Origin before side effects", async () => {
    const h = createHarness();
    try {
      const { admin } = await loginAdminAndMember(h);
      const rider = h.db
        .select()
        .from(users)
        .all()
        .find((row) => row.email === "rider@example.com");
      const riderId = rider?.id ?? "missing";
      const routes: Array<{
        path: string;
        method: string;
        body?: unknown;
      }> = [
        {
          path: "/admin/allowlist",
          method: "POST",
          body: { email: "friend@example.com" },
        },
        {
          path: "/admin/allowlist/rider%40example.com",
          method: "DELETE",
        },
        { path: `/admin/users/${riderId}/revoke`, method: "POST" },
      ];

      for (const route of routes) {
        for (const origin of [null, FOREIGN_ORIGIN]) {
          const response = await mutate(h, route.path, {
            method: route.method,
            cookie: admin,
            origin,
            ...(route.body === undefined ? {} : { body: route.body }),
          });
          expect(response.status).toBe(403);
          expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
        }
      }

      // Nothing happened: no added email, no removed row, no revoked session.
      expect(
        h.db.select().from(allowedEmails).all().some(
          (row) => row.email === "friend@example.com",
        ),
      ).toBe(false);
      expect(
        h.db
          .select()
          .from(allowedEmails)
          .all()
          .some((row) => row.email === "rider@example.com"),
      ).toBe(true);
      expect(
        h.db
          .select()
          .from(sessions)
          .all()
          .filter((row) => row.userId === riderId),
      ).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("same-origin admin mutations and logout succeed", async () => {
    const h = createHarness();
    try {
      const { admin, member } = await loginAdminAndMember(h);
      const added = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "friend@example.com" },
      });
      expect(added.status).toBe(201);

      const removed = await mutate(
        h,
        "/admin/allowlist/friend%40example.com",
        { method: "DELETE", cookie: admin },
      );
      expect(removed.status).toBe(204);

      const loggedOut = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: member,
      });
      expect(loggedOut.status).toBe(204);

      const rider = h.db
        .select()
        .from(users)
        .all()
        .find((row) => row.email === "rider@example.com");
      const revoked = await mutate(
        h,
        `/admin/users/${rider?.id ?? "missing"}/revoke`,
        { method: "POST", cookie: admin },
      );
      expect(revoked.status).toBe(204);
    } finally {
      h.cleanup();
    }
  });

  test("read-only routes need no Origin header", async () => {
    const h = createHarness();
    try {
      const { admin } = await loginAdminAndMember(h);
      for (const path of ["/admin/allowlist", "/admin/users", "/me"]) {
        const response = await getWithSession(h, path, admin);
        expect(response.status).toBe(200);
      }
    } finally {
      h.cleanup();
    }
  });
});

describe("rate limiting per scope", () => {
  test("auth start is 10/min/IP and resets after the window", async () => {
    const h = createHarness();
    try {
      const ip = "198.51.100.20";
      for (let index = 0; index < RATE_LIMITS.authStart.limit; index += 1) {
        const started = await startLogin(h, { ip });
        expect(started.response.status).toBe(302);
      }
      const limited = await startLogin(h, { ip });
      expect(limited.response.status).toBe(429);
      expect(await errorCode(limited.response)).toBe("RATE_LIMITED");
      const retryAfter = Number(
        limited.response.headers.get("retry-after"),
      );
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(
        RATE_LIMITS.authStart.windowMs / 1_000,
      );

      h.clock.advance(RATE_LIMIT_WINDOW_MS);
      const reset = await startLogin(h, { ip });
      expect(reset.response.status).toBe(302);
    } finally {
      h.cleanup();
    }
  });

  test("auth callback has its own 10/min/IP bucket", async () => {
    const h = createHarness();
    try {
      const ip = "198.51.100.21";
      for (let index = 0; index < RATE_LIMITS.authCallback.limit; index += 1) {
        // No state: each attempt is a cheap state_mismatch redirect that still
        // counts against the callback bucket.
        const response = await h.app.handle(
          new Request(
            `${h.config.appOrigin}/auth/google/callback?code=c&state=missing-${index}`,
            { headers: { "x-forwarded-for": ip } },
          ),
        );
        expect(response.status).toBe(302);
      }
      const limited = await h.app.handle(
        new Request(`${h.config.appOrigin}/auth/google/callback`, {
          headers: { "x-forwarded-for": ip },
        }),
      );
      expect(limited.status).toBe(429);
      expect(await errorCode(limited)).toBe("RATE_LIMITED");
      expect(limited.headers.get("retry-after")).not.toBeNull();

      // The start bucket is a different scope and is still clean for this IP.
      const started = await startLogin(h, { ip });
      expect(started.response.status).toBe(302);
    } finally {
      h.cleanup();
    }
  });

  test("authenticated API traffic is capped at 120/min/user", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com");
      const limit = RATE_LIMITS.api.limit;
      for (let index = 0; index < limit; index += 1) {
        const response = await getWithSession(h, "/me", member.cookie);
        expect(response.status).toBe(200);
      }
      const limited = await getWithSession(h, "/me", member.cookie);
      expect(limited.status).toBe(429);
      expect(await errorCode(limited)).toBe("RATE_LIMITED");
      expect(limited.headers.get("retry-after")).not.toBeNull();
      // A 429 is not a session event: the session row survives.
      expect(h.db.select().from(sessions).all()).toHaveLength(1);

      // Another user has an independent bucket.
      allow(h, "other@example.com");
      const other = await login(h, "other@example.com", { sub: "sub-other" });
      const otherMe = await getWithSession(h, "/me", other.cookie);
      expect(otherMe.status).toBe(200);

      h.clock.advance(RATE_LIMIT_WINDOW_MS);
      const reset = await getWithSession(h, "/me", member.cookie);
      expect(reset.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  test("admin mutations are capped at 30/min/user while reads stay available", async () => {
    const h = createHarness();
    try {
      const { admin } = await loginAdminAndMember(h);
      const limit = RATE_LIMITS.adminMutation.limit;
      for (let index = 0; index < limit; index += 1) {
        const response = await mutate(h, "/admin/allowlist", {
          method: "POST",
          cookie: admin,
          body: { email: `bulk-${index}@example.com` },
        });
        expect(response.status).toBe(201);
      }

      const limited = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "one-too-many@example.com" },
      });
      expect(limited.status).toBe(429);
      expect(await errorCode(limited)).toBe("RATE_LIMITED");
      const retryAfter = limited.headers.get("retry-after");
      expect(retryAfter).not.toBeNull();
      expect(
        h.db
          .select()
          .from(allowedEmails)
          .all()
          .some((row) => row.email === "one-too-many@example.com"),
      ).toBe(false);

      // GET /admin/allowlist is not an admin mutation and still answers.
      const read = await getWithSession(h, "/admin/allowlist", admin);
      expect(read.status).toBe(200);

      // The admin mutation window resets independently after one minute.
      h.clock.advance(RATE_LIMIT_WINDOW_MS);
      const afterReset = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "after-reset@example.com" },
      });
      expect(afterReset.status).toBe(201);
    } finally {
      h.cleanup();
    }
  });

  test("the api bucket is per user, not global", async () => {
    const h = createHarness();
    try {
      allow(h, "first@example.com");
      allow(h, "second@example.com");
      const first = await login(h, "first@example.com", { sub: "sub-first" });
      const second = await login(h, "second@example.com", { sub: "sub-second" });
      const limit = RATE_LIMITS.api.limit;

      for (let index = 0; index < limit; index += 1) {
        await getWithSession(h, "/me", first.cookie);
      }
      expect(
        (await getWithSession(h, "/me", first.cookie)).status,
      ).toBe(429);
      expect(
        (await getWithSession(h, "/me", second.cookie)).status,
      ).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  // nginx uses $proxy_add_x_forwarded_for, which appends the real peer to a
  // client-supplied header ("forged, real"). clientIp() now trusts the
  // nginx-set X-Real-IP (and falls back to the rightmost proxy-appended hop),
  // so rotating a forged prefix can no longer pick a fresh bucket.
  // The outer nginx limit_req zone (design §11.3) is tracked by deploy task #2784.
  test(
    "keys IP limits on the trusted proxy hop, not a forged X-Forwarded-For prefix",
    async () => {
      const h = createHarness();
      try {
        const real = "203.0.113.77";
        const start = (forged: string) =>
          h.app.handle(
            new Request(`${h.config.appOrigin}/auth/google/start`, {
              headers: {
                "x-forwarded-for": `${forged}, ${real}`,
                "x-real-ip": real,
              },
            }),
          );
        for (let index = 0; index < RATE_LIMITS.authStart.limit; index += 1) {
          expect((await start(`198.18.0.${index}`)).status).toBe(302);
        }
        const limited = await start("198.18.0.99");
        expect(limited.status).toBe(429);
      } finally {
        h.cleanup();
      }
    },
  );

  test("a 429 carries the contract error envelope and request id", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com");
      for (let index = 0; index < RATE_LIMITS.api.limit; index += 1) {
        await getWithSession(h, "/me", member.cookie);
      }
      const limited = await getWithSession(h, "/me", member.cookie);
      const body = (await limited.json()) as ApiErrorBody;
      expect(body.error.code).toBe("RATE_LIMITED");
      expect(body.error.requestId).toBe(
        limited.headers.get("x-request-id") ?? "",
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("CSRF exemption seam for server-to-server callbacks", () => {
  test("an exact exempt path skips the Origin check while other mutating routes still reject", async () => {
    const h = createHarness({ csrfExemptPaths: ["/livekit/webhook"] });
    try {
      const app = h.app
        .post("/livekit/webhook", () => ({ received: true }))
        .post("/livekit/webhook/extra", () => ({ received: true }));

      const exempt = await app.handle(
        new Request(`${h.config.appOrigin}/livekit/webhook`, {
          method: "POST",
        }),
      );
      expect(exempt.status).toBe(200);
      expect(await exempt.json()).toEqual({ received: true });

      // The exemption is an exact path, never a prefix.
      const prefix = await app.handle(
        new Request(`${h.config.appOrigin}/livekit/webhook/extra`, {
          method: "POST",
        }),
      );
      expect(prefix.status).toBe(403);
      expect(await errorCode(prefix)).toBe("CSRF_ORIGIN_MISMATCH");

      // Browser-facing mutating routes keep the Origin requirement.
      const logout = await mutate(h, "/auth/logout", {
        method: "POST",
        origin: null,
      });
      expect(logout.status).toBe(403);
      expect(await errorCode(logout)).toBe("CSRF_ORIGIN_MISMATCH");
    } finally {
      h.cleanup();
    }
  });

  test("nothing is exempt when createApp receives no list", async () => {
    const h = createHarness();
    try {
      const app = h.app.post("/livekit/webhook", () => ({ received: true }));
      const response = await app.handle(
        new Request(`${h.config.appOrigin}/livekit/webhook`, {
          method: "POST",
        }),
      );
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
    } finally {
      h.cleanup();
    }
  });
});
