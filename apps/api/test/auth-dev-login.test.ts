import { describe, expect, test } from "bun:test";
import { RATE_LIMIT_WINDOW_MS, RATE_LIMITS } from "@mono-talk/shared";
import { sha256Hex } from "../src/auth/crypto";
import { auditEntries, sessions, users } from "../src/db/schema";
import { createLogger } from "../src/logging";
import {
  DEV_LOGIN_EMAIL,
  DEV_LOGIN_PASSWORD,
  allow,
  cookieHeader,
  createHarness,
  disallow,
  errorCode,
  getWithSession,
  hashEmail,
  postDevLogin,
  setCookies,
  type Harness,
} from "./support/auth";

const FOREIGN_ORIGIN = "https://evil.example";

/** Harness with the test-only local login enabled and its email allowlisted. */
function devLoginHarness(options: { allow?: boolean; logger?: ReturnType<typeof createLogger> } = {}): Harness {
  const h = createHarness({
    devLogin: { email: DEV_LOGIN_EMAIL, password: DEV_LOGIN_PASSWORD },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  if (options.allow ?? true) {
    allow(h, DEV_LOGIN_EMAIL);
  }
  return h;
}

describe("GET /auth/methods", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly googleEnv: { clientId: string; clientSecret: string } | null;
    readonly devLogin: { email: string; password: string } | null;
    readonly expected: { google: boolean; local: boolean };
  }> = [
    {
      name: "google only",
      googleEnv: { clientId: "client", clientSecret: "secret" },
      devLogin: null,
      expected: { google: true, local: false },
    },
    {
      name: "local only",
      googleEnv: null,
      devLogin: { email: DEV_LOGIN_EMAIL, password: DEV_LOGIN_PASSWORD },
      expected: { google: false, local: true },
    },
    {
      name: "both",
      googleEnv: { clientId: "client", clientSecret: "secret" },
      devLogin: { email: DEV_LOGIN_EMAIL, password: DEV_LOGIN_PASSWORD },
      expected: { google: true, local: true },
    },
    {
      name: "neither",
      googleEnv: null,
      devLogin: null,
      expected: { google: false, local: false },
    },
  ];

  for (const item of cases) {
    test(`reports ${JSON.stringify(item.expected)} for ${item.name}`, async () => {
      const h = createHarness({
        googleEnv: item.googleEnv,
        devLogin: item.devLogin,
      });
      try {
        const response = await h.app.handle(
          new Request(`${h.config.appOrigin}/auth/methods`),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(item.expected);
      } finally {
        h.cleanup();
      }
    });
  }

  test("reflects the loaded config fields directly", async () => {
    const h = devLoginHarness();
    try {
      const response = await h.app.handle(
        new Request(`${h.config.appOrigin}/auth/methods`),
      );
      expect(await response.json()).toEqual({
        google: h.config.google.clientId !== null,
        local: h.config.devLogin !== null,
      });
    } finally {
      h.cleanup();
    }
  });
});

describe("POST /auth/dev-login success", () => {
  test("answers 204, sets the normal session cookie and records the synthetic user", async () => {
    const h = devLoginHarness();
    try {
      // The stored email is normalized; the synthetic sub uses the same value.
      const response = await postDevLogin(h, {
        email: "Dev@Example.COM",
      });
      expect(response.status).toBe(204);

      const cookies = setCookies(response);
      const session = cookieHeader(cookies, "__Host-mt_session");
      expect(session).not.toBeNull();
      expect(session?.header).toContain("__Host-mt_session=");

      const rows = h.db.select().from(users).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        googleSub: `dev:${DEV_LOGIN_EMAIL}`,
        email: DEV_LOGIN_EMAIL,
        name: "dev",
        isAdmin: false,
      });

      const audit = h.db.select().from(auditEntries).all();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorUserId: rows[0]?.id,
        action: "auth.dev_login",
        targetType: "user",
        targetId: rows[0]?.id,
        meta: null,
      });

      const me = await getWithSession(h, "/me", session?.header ?? null);
      expect(me.status).toBe(200);
      const body = (await me.json()) as {
        user: { email: string; name: string };
      };
      expect(body.user).toMatchObject({
        email: DEV_LOGIN_EMAIL,
        name: "dev",
      });
    } finally {
      h.cleanup();
    }
  });

  test("a second login for the same email reuses the synthetic user row", async () => {
    const h = devLoginHarness();
    try {
      expect((await postDevLogin(h)).status).toBe(204);
      expect((await postDevLogin(h)).status).toBe(204);
      expect(h.db.select().from(users).all()).toHaveLength(1);
      expect(h.db.select().from(sessions).all()).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });
});

describe("POST /auth/dev-login guards", () => {
  test("the feature is off when DEV_LOGIN_* is unset: 404 without side effects", async () => {
    const h = createHarness();
    try {
      const response = await postDevLogin(h);
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe("NOT_FOUND");
      expect(setCookies(response)).toHaveLength(0);
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a wrong password is 401 UNAUTHENTICATED without user, session or audit", async () => {
    const h = devLoginHarness();
    try {
      const response = await postDevLogin(h, { password: "wrong-password" });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("UNAUTHENTICATED");
      expect(setCookies(response)).toHaveLength(0);
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a non-allowlisted email with the right password is 403 NOT_ALLOWED and audits only a hash", async () => {
    const h = devLoginHarness({ allow: false });
    try {
      const response = await postDevLogin(h, { email: "Stranger@Example.com" });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("NOT_ALLOWED");
      expect(setCookies(response)).toHaveLength(0);
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);

      const audit = h.db.select().from(auditEntries).all();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorUserId: null,
        action: "auth.denied",
        targetType: "email",
        targetId: hashEmail("Stranger@Example.com"),
        meta: { reason: "not_allowed", method: "dev_login" },
      });
      expect(JSON.stringify(audit)).not.toContain("Stranger@Example.com");
    } finally {
      h.cleanup();
    }
  });

  test("a wrong password does not reveal whether the email is allowlisted", async () => {
    const h = devLoginHarness();
    try {
      const allowed = await postDevLogin(h, {
        email: DEV_LOGIN_EMAIL,
        password: "wrong-password",
      });
      const denied = await postDevLogin(h, {
        email: "unknown@example.com",
        password: "wrong-password",
      });

      expect(allowed.status).toBe(401);
      expect(denied.status).toBe(401);
      const allowedBody = (await allowed.json()) as {
        error: Record<string, unknown>;
      };
      const deniedBody = (await denied.json()) as {
        error: Record<string, unknown>;
      };
      // Same status and identical public fields: only the per-request id may
      // differ, so an anonymous caller cannot tell the two emails apart.
      expect({ ...allowedBody.error, requestId: "same" }).toEqual({
        ...deniedBody.error,
        requestId: "same",
      });
      expect(allowedBody.error).not.toHaveProperty("details");
      expect(deniedBody.error).not.toHaveProperty("details");
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("POST /auth/dev-login CSRF and rate limits", () => {
  test("a missing or foreign Origin is rejected before any side effect", async () => {
    const h = devLoginHarness();
    try {
      for (const origin of [null, FOREIGN_ORIGIN, `${h.config.appOrigin}/`]) {
        const response = await postDevLogin(h, { origin });
        expect(response.status).toBe(403);
        expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
      }
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("the api bucket returns 429 after its budget and resets after the window", async () => {
    const h = devLoginHarness();
    try {
      const ip = "198.51.100.40";
      for (let index = 0; index < RATE_LIMITS.api.limit; index += 1) {
        const response = await postDevLogin(h, {
          password: "wrong-password",
          ip,
        });
        expect(response.status).toBe(401);
      }

      const limited = await postDevLogin(h, {
        password: "wrong-password",
        ip,
      });
      expect(limited.status).toBe(429);
      expect(await errorCode(limited)).toBe("RATE_LIMITED");
      const retryAfter = Number(limited.headers.get("retry-after"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(
        RATE_LIMITS.api.windowMs / 1_000,
      );

      // The configured budget is per IP: another address is unaffected.
      expect(
        (
          await postDevLogin(h, {
            password: "wrong-password",
            ip: "198.51.100.41",
          })
        ).status,
      ).toBe(401);

      h.clock.advance(RATE_LIMIT_WINDOW_MS);
      expect(
        (await postDevLogin(h, { password: "wrong-password", ip })).status,
      ).toBe(401);
    } finally {
      h.cleanup();
    }
  });
});

describe("POST /auth/dev-login secrecy and revocation", () => {
  test("never writes the password, an email or a secret to logs or audit rows", async () => {
    const lines: string[] = [];
    const logger = createLogger("debug", (line) => {
      lines.push(line);
    });
    const h = devLoginHarness({ logger });
    try {
      expect((await postDevLogin(h)).status).toBe(204);
      expect((await postDevLogin(h, { password: "wrong-password" })).status).toBe(
        401,
      );
      expect(
        (
          await postDevLogin(h, {
            email: "stranger@example.com",
          })
        ).status,
      ).toBe(403);

      const audit = h.db.select().from(auditEntries).all();
      const userRows = h.db.select().from(users).all();
      // Logs and audit rows are the observable surfaces; the users table is
      // checked separately because it legitimately stores the email.
      const observable = [...lines, JSON.stringify(audit)].join("\n");

      expect(observable).not.toContain(DEV_LOGIN_PASSWORD);
      expect(observable).not.toContain("wrong-password");
      // Neither the password nor any digest of it is persisted or logged.
      expect(observable).not.toContain(sha256Hex(DEV_LOGIN_PASSWORD));
      expect(observable.toLowerCase()).not.toContain(DEV_LOGIN_EMAIL);
      expect(observable.toLowerCase()).not.toContain("stranger@example.com");
      expect(observable).not.toContain("password");

      // The password never becomes a user column either.
      const storedUser = JSON.stringify(userRows);
      expect(Object.keys(userRows[0] ?? {})).not.toContain("password");
      expect(storedUser).not.toContain(DEV_LOGIN_PASSWORD);
      expect(storedUser).not.toContain(sha256Hex(DEV_LOGIN_PASSWORD));

      // Observable through ids/hashes, not credentials.
      expect(observable).toContain(hashEmail("stranger@example.com"));
      expect(audit.find((row) => row.action === "auth.dev_login")?.meta).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("removing the email from the allowlist invalidates an existing dev-login session", async () => {
    const h = devLoginHarness();
    try {
      const response = await postDevLogin(h);
      const session = cookieHeader(
        setCookies(response),
        "__Host-mt_session",
      );
      expect((await getWithSession(h, "/me", session?.header ?? null)).status).toBe(
        200,
      );

      disallow(h, DEV_LOGIN_EMAIL);

      const me = await getWithSession(h, "/me", session?.header ?? null);
      expect(me.status).toBe(403);
      expect(await errorCode(me)).toBe("NOT_ALLOWED");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
