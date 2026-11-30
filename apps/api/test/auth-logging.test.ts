import { describe, expect, test } from "bun:test";
import { createLogger, REDACTED } from "../src/logging";
import { sessions, users } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  TEST_IP,
  allow,
  createHarness,
  finishLogin,
  hashEmail,
  login,
  mutate,
  startLogin,
} from "./support/auth";

interface CapturedLogs {
  readonly lines: string[];
  readonly logger: ReturnType<typeof createLogger>;
}

function captureLogs(): CapturedLogs {
  const lines: string[] = [];
  const logger = createLogger("debug", (line) => {
    lines.push(line);
  });
  return { lines, logger };
}

describe("end-to-end log redaction", () => {
  test("auth and admin flows never log raw emails, tokens, state or IPs", async () => {
    const { lines, logger } = captureLogs();
    const h = createHarness({ logger });
    try {
      allow(h, "rider@example.com");
      const start = await startLogin(h);
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const rider = await login(h, "rider@example.com", { sub: "sub-rider" });

      // Denied login: a raw email never reaches the sink.
      await login(h, "Stranger@Example.com");

      // Email change to a non-allowlisted address.
      const change = await startLogin(h);
      await finishLogin(h, change.state, {
        email: "changed@example.com",
        sub: "sub-rider",
      });

      // Administrative mutations.
      const added = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin.cookie,
        body: { email: "friend@example.com" },
      });
      expect(added.status).toBe(201);
      const riderId =
        h.db
          .select()
          .from(users)
          .all()
          .find((row) => row.email === "changed@example.com")?.id ?? "";
      const revoked = await mutate(h, `/admin/users/${riderId}/revoke`, {
        method: "POST",
        cookie: admin.cookie,
      });
      expect(revoked.status).toBe(204);
      const removed = await mutate(
        h,
        "/admin/allowlist/friend%40example.com",
        { method: "DELETE", cookie: admin.cookie },
      );
      expect(removed.status).toBe(204);

      expect(lines.length).toBeGreaterThan(5);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      const combined = lines.join("\n");
      const lowered = combined.toLowerCase();

      // No plain email, in any casing or encoding.
      for (const email of [
        ADMIN_EMAIL,
        "rider@example.com",
        "Stranger@Example.com",
        "changed@example.com",
        "friend@example.com",
      ]) {
        expect(lowered).not.toContain(email.toLowerCase());
      }

      // No credential material.
      expect(combined).not.toContain(start.state ?? "missing-oauth-state");
      expect(combined).not.toContain(rider.sessionCookie ?? "missing-token");
      expect(combined).not.toContain(admin.sessionCookie ?? "missing-token");
      expect(lowered).not.toContain("bearer ");
      expect(combined).not.toContain("__Host-mt_session=");
      expect(combined).not.toContain("__Host-mt_oauth=");

      // No raw IP addresses.
      expect(combined).not.toContain(TEST_IP);

      // Denials and logins are still observable through their hashes.
      expect(combined).toContain(hashEmail("stranger@example.com"));
      expect(combined).toContain(hashEmail("rider@example.com"));
      expect(combined).toContain(hashEmail(ADMIN_EMAIL));

      // A logged-in user id is not a secret and stays useful for support.
      const adminRow = h.db
        .select()
        .from(users)
        .all()
        .find((row) => row.email === ADMIN_EMAIL);
      expect(combined).toContain(adminRow?.id ?? "missing-user-id");
    } finally {
      h.cleanup();
    }
  });

  test("the structured logger redacts every documented key shape", () => {
    const { lines, logger } = captureLogs();
    logger.info("security.test", {
      cookie: "session=abc",
      authorization: "Bearer abc",
      token: "abc",
      idToken: "abc",
      accessToken: "abc",
      refreshToken: "abc",
      password: "abc",
      secret: "abc",
      clientSecret: "abc",
      nested: {
        deeper: {
          authorization: "Bearer nested",
          token: "nested",
          safe: "keep",
        },
      },
      emailHash: hashEmail("rider@example.com"),
    });

    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    for (const key of [
      "cookie",
      "authorization",
      "token",
      "idToken",
      "accessToken",
      "refreshToken",
      "password",
      "secret",
      "clientSecret",
    ]) {
      expect(record[key]).toBe(REDACTED);
    }
    expect(record["nested"]).toEqual({
      deeper: {
        authorization: REDACTED,
        token: REDACTED,
        safe: "keep",
      },
    });
    expect(record["emailHash"]).toBe(hashEmail("rider@example.com"));
    expect(lines.join("\n")).not.toContain("Bearer abc");
    expect(lines.join("\n")).not.toContain("Bearer nested");
  });

  // The logger redacts "cookie" but not the wire header name "set-cookie", so a
  // headers bag logged as-is would leak the session cookie. No current call
  // site logs headers; reported as a low-severity hardening gap.
  test.failing("redacts the set-cookie header name as well as cookie", () => {
    const { lines, logger } = captureLogs();
    logger.info("headers", {
      "set-cookie": "__Host-mt_session=secret-value",
    });
    expect(lines.join("\n")).not.toContain("secret-value");
    expect(lines[0]).toContain(REDACTED);
  });

  // Design §11.4 says "*.token": token-suffixed keys must be redacted in any
  // casing. The current exact-name set misses camelCase and snake_case forms;
  // no current call site uses them. Reported as a low-severity hardening gap.
  test.failing("redacts token-suffixed keys in camelCase and snake_case", () => {
    const { lines, logger } = captureLogs();
    logger.info("tokens", {
      sessionToken: "camel-secret",
      session_token: "snake-secret",
    });
    expect(lines.join("\n")).not.toContain("camel-secret");
    expect(lines.join("\n")).not.toContain("snake-secret");
  });

  test("session rows are the only place a token hash lives, never a raw token", async () => {
    const { lines, logger } = captureLogs();
    const h = createHarness({ logger });
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const row = h.db.select().from(sessions).all()[0];
      expect(row?.id).not.toBe(result.sessionCookie);
      expect(lines.join("\n")).not.toContain(result.sessionCookie ?? "x");
    } finally {
      h.cleanup();
    }
  });
});
