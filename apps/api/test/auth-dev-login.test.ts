import { describe, expect, test } from "bun:test";
import { RATE_LIMIT_WINDOW_MS, RATE_LIMITS } from "@mono-talk/shared";
import { sha256Hex } from "../src/auth/crypto";
import { auditEntries, sessions, users } from "../src/db/schema";
import { createLogger } from "../src/logging";
import {
  DEV_LOGIN_EMAIL,
  DEV_LOGIN_PASSWORD,
  DEV_LOGIN_SECOND_EMAIL,
  DEV_LOGIN_SECOND_PASSWORD,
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

const SECOND = {
  email: DEV_LOGIN_SECOND_EMAIL,
  password: DEV_LOGIN_SECOND_PASSWORD,
} as const;

/**
 * Harness with the test-only local login enabled and its email(s) allowlisted.
 * `second` additionally configures the optional second account.
 */
function devLoginHarness(
  options: {
    allow?: boolean;
    second?: { email: string; password: string };
    logger?: ReturnType<typeof createLogger>;
  } = {},
): Harness {
  const second = options.second ?? null;
  const h = createHarness({
    devLogin: {
      email: DEV_LOGIN_EMAIL,
      password: DEV_LOGIN_PASSWORD,
      ...(second === null ? {} : { second }),
    },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  if (options.allow ?? true) {
    allow(h, DEV_LOGIN_EMAIL);
    if (second !== null) {
      allow(h, second.email);
    }
  }
  return h;
}

/** The error body minus the request id, for indistinguishability assertions. */
async function publicErrorBody(
  response: Response,
): Promise<Record<string, unknown>> {
  const body = (await response.json()) as { error: Record<string, unknown> };
  return { ...body.error, requestId: "same" };
}

describe("GET /auth/methods", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly googleEnv: { clientId: string; clientSecret: string } | null;
    readonly devLogin: {
      email?: string;
      password?: string;
      second?: { email: string; password: string };
    } | null;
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
      name: "second local pair only",
      googleEnv: null,
      devLogin: { second: SECOND },
      expected: { google: false, local: true },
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

describe("POST /auth/dev-login configured accounts", () => {
  test("both configured pairs sign in as distinct users with separate sessions", async () => {
    const h = devLoginHarness({ second: SECOND });
    try {
      const first = await postDevLogin(h, { email: DEV_LOGIN_EMAIL });
      const second = await postDevLogin(h, {
        email: SECOND.email,
        password: SECOND.password,
      });
      expect(first.status).toBe(204);
      expect(second.status).toBe(204);

      const firstSession = cookieHeader(
        setCookies(first),
        "__Host-mt_session",
      );
      const secondSession = cookieHeader(
        setCookies(second),
        "__Host-mt_session",
      );
      expect(firstSession).not.toBeNull();
      expect(secondSession).not.toBeNull();
      expect(firstSession?.value).not.toBe(secondSession?.value);

      const userRows = h.db.select().from(users).all();
      expect(userRows).toHaveLength(2);
      expect(userRows.map((row) => row.googleSub).sort()).toEqual(
        [`dev:${DEV_LOGIN_EMAIL}`, `dev:${SECOND.email}`].sort(),
      );
      expect(h.db.select().from(sessions).all()).toHaveLength(2);

      const firstMe = await getWithSession(
        h,
        "/me",
        firstSession?.header ?? null,
      );
      const secondMe = await getWithSession(
        h,
        "/me",
        secondSession?.header ?? null,
      );
      expect(firstMe.status).toBe(200);
      expect(secondMe.status).toBe(200);
      const firstBody = (await firstMe.json()) as {
        user: { id: string; email: string; name: string };
      };
      const secondBody = (await secondMe.json()) as {
        user: { id: string; email: string; name: string };
      };
      // Each session resolves to its own user: no cross-account leakage.
      expect(firstBody.user).toMatchObject({
        email: DEV_LOGIN_EMAIL,
        name: "dev",
      });
      expect(secondBody.user).toMatchObject({
        email: SECOND.email,
        name: "dev2",
      });
      expect(firstBody.user.id).not.toBe(secondBody.user.id);
    } finally {
      h.cleanup();
    }
  });

  test("a password never works with the other account's email", async () => {
    const h = devLoginHarness({ second: SECOND });
    try {
      const firstWithSecond = await postDevLogin(h, {
        email: DEV_LOGIN_EMAIL,
        password: SECOND.password,
      });
      const secondWithFirst = await postDevLogin(h, {
        email: SECOND.email,
        password: DEV_LOGIN_PASSWORD,
      });
      expect(firstWithSecond.status).toBe(401);
      expect(secondWithFirst.status).toBe(401);
      expect(await publicErrorBody(firstWithSecond)).toEqual(
        await publicErrorBody(secondWithFirst),
      );
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("each configured email needs its own allowlist entry", async () => {
    const h = devLoginHarness({ second: SECOND });
    disallow(h, SECOND.email);
    try {
      expect((await postDevLogin(h)).status).toBe(204);
      const second = await postDevLogin(h, {
        email: SECOND.email,
        password: SECOND.password,
      });
      expect(second.status).toBe(403);
      expect(h.db.select().from(users).all()).toHaveLength(1);
      expect(h.db.select().from(sessions).all()).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("the second account works when it is the only configured pair", async () => {
    const h = createHarness({ devLogin: { second: SECOND } });
    allow(h, SECOND.email);
    try {
      const second = await postDevLogin(h, {
        email: SECOND.email,
        password: SECOND.password,
      });
      expect(second.status).toBe(204);

      // The unconfigured primary pair is rejected like a wrong password.
      const first = await postDevLogin(h, {
        email: DEV_LOGIN_EMAIL,
        password: DEV_LOGIN_PASSWORD,
      });
      expect(first.status).toBe(401);

      const userRows = h.db.select().from(users).all();
      expect(userRows).toHaveLength(1);
      expect(userRows[0]).toMatchObject({
        googleSub: `dev:${SECOND.email}`,
        email: SECOND.email,
      });
    } finally {
      h.cleanup();
    }
  });

  test("the second account cannot sign in when only the first pair is configured", async () => {
    const h = devLoginHarness();
    // Allowlisting the address must not be enough: it is not a configured pair.
    allow(h, SECOND.email);
    try {
      const second = await postDevLogin(h, {
        email: SECOND.email,
        password: SECOND.password,
      });
      const wrongPassword = await postDevLogin(h, {
        email: DEV_LOGIN_EMAIL,
        password: "wrong-password",
      });
      expect(second.status).toBe(401);
      expect(wrongPassword.status).toBe(401);
      expect(await publicErrorBody(second)).toEqual(
        await publicErrorBody(wrongPassword),
      );
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("both emails match after the same trim/lowercase normalisation as the login path", async () => {
    const h = devLoginHarness({ second: SECOND });
    try {
      const first = await postDevLogin(h, {
        email: "  Dev@Example.COM \t",
        password: DEV_LOGIN_PASSWORD,
      });
      const second = await postDevLogin(h, {
        email: "dev2@EXAMPLE.com ",
        password: SECOND.password,
      });
      expect(first.status).toBe(204);
      expect(second.status).toBe(204);

      const userRows = h.db.select().from(users).all();
      expect(userRows.map((row) => row.email).sort()).toEqual(
        [DEV_LOGIN_EMAIL, SECOND.email].sort(),
      );
      expect(userRows.map((row) => row.googleSub).sort()).toEqual(
        [`dev:${DEV_LOGIN_EMAIL}`, `dev:${SECOND.email}`].sort(),
      );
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

  test("a configured but non-allowlisted email with the right password is 403 NOT_ALLOWED and audits only a hash", async () => {
    const h = devLoginHarness({ allow: false });
    try {
      const response = await postDevLogin(h, { email: DEV_LOGIN_EMAIL });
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
        targetId: hashEmail(DEV_LOGIN_EMAIL),
        meta: { reason: "not_allowed", method: "dev_login" },
      });
      expect(JSON.stringify(audit)).not.toContain(DEV_LOGIN_EMAIL);
    } finally {
      h.cleanup();
    }
  });

  test("a non-configured email is rejected exactly like a wrong password, even when allowlisted", async () => {
    const h = devLoginHarness();
    // An allowlisted address that is not a configured dev account: the shared
    // password alone must not mint a `dev:<email>` user for it.
    const other = "other@example.com";
    allow(h, other);
    try {
      const wrongPassword = await postDevLogin(h, {
        email: DEV_LOGIN_EMAIL,
        password: "wrong-password",
      });
      const nonConfigured = await postDevLogin(h, {
        email: other,
        password: DEV_LOGIN_PASSWORD,
      });
      const unknownAddress = await postDevLogin(h, {
        email: "unknown@example.com",
        password: DEV_LOGIN_PASSWORD,
      });

      const responses = [wrongPassword, nonConfigured, unknownAddress];
      for (const response of responses) {
        expect(response.status).toBe(401);
        expect(setCookies(response)).toHaveLength(0);
      }
      // Same status and identical public fields: a caller cannot tell a
      // configured email, an allowlisted non-configured email and an unknown
      // address apart.
      const bodies = await Promise.all(responses.map(publicErrorBody));
      const reference = bodies[0] ?? {};
      for (const body of bodies) {
        expect(body.code).toBe("UNAUTHENTICATED");
        expect(body).not.toHaveProperty("details");
        expect(body).toEqual(reference);
      }
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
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
      expect(await publicErrorBody(allowed)).toEqual(
        await publicErrorBody(denied),
      );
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
    const h = devLoginHarness({ logger, second: SECOND });
    // The second account is configured but not allowlisted: its correct pair
    // still reaches the allowlist gate and is audited as a denial.
    disallow(h, SECOND.email);
    try {
      expect((await postDevLogin(h)).status).toBe(204);
      expect((await postDevLogin(h, { password: "wrong-password" })).status).toBe(
        401,
      );
      expect(
        (
          await postDevLogin(h, {
            email: SECOND.email,
            password: SECOND.password,
          })
        ).status,
      ).toBe(403);

      const audit = h.db.select().from(auditEntries).all();
      const userRows = h.db.select().from(users).all();
      // Logs and audit rows are the observable surfaces; the users table is
      // checked separately because it legitimately stores the email.
      const observable = [...lines, JSON.stringify(audit)].join("\n");

      expect(observable).not.toContain(DEV_LOGIN_PASSWORD);
      expect(observable).not.toContain(DEV_LOGIN_SECOND_PASSWORD);
      expect(observable).not.toContain("wrong-password");
      // Neither the password nor any digest of it is persisted or logged.
      expect(observable).not.toContain(sha256Hex(DEV_LOGIN_PASSWORD));
      expect(observable).not.toContain(sha256Hex(DEV_LOGIN_SECOND_PASSWORD));
      expect(observable.toLowerCase()).not.toContain(DEV_LOGIN_EMAIL);
      expect(observable.toLowerCase()).not.toContain(DEV_LOGIN_SECOND_EMAIL);
      expect(observable).not.toContain("password");

      // The password never becomes a user column either.
      const storedUser = JSON.stringify(userRows);
      expect(Object.keys(userRows[0] ?? {})).not.toContain("password");
      expect(storedUser).not.toContain(DEV_LOGIN_PASSWORD);
      expect(storedUser).not.toContain(DEV_LOGIN_SECOND_PASSWORD);
      expect(storedUser).not.toContain(sha256Hex(DEV_LOGIN_PASSWORD));
      expect(storedUser).not.toContain(sha256Hex(DEV_LOGIN_SECOND_PASSWORD));

      // Observable through ids/hashes, not credentials.
      expect(observable).toContain(hashEmail(SECOND.email));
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
