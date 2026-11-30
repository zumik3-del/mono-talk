import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ensureAdminBootstrap } from "../src/db/bootstrap";
import { allowedEmails, users } from "../src/db/schema";
import { loadConfig, ConfigError } from "../src/config";
import { createMigratedDatabase } from "./support/database";

const T0 = new Date("2026-11-30T10:00:00.000Z");
const T1 = new Date("2026-12-01T10:00:00.000Z");

describe("ensureAdminBootstrap", () => {
  test("inserts the bootstrap allowlist row once and keeps it on re-run", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      const first = ensureAdminBootstrap(
        handle.db,
        "  Admin@Example.com ",
        T0,
      );
      expect(first.allowlistInserted).toBe(true);

      const rows = handle.db.select().from(allowedEmails).all();
      expect(rows).toEqual([
        {
          email: "admin@example.com",
          addedByUserId: null,
          source: "bootstrap",
          note: null,
          createdAt: T0,
        },
      ]);

      const second = ensureAdminBootstrap(handle.db, "admin@example.com", T1);
      expect(second.allowlistInserted).toBe(false);
      expect(handle.db.select().from(allowedEmails).all()).toEqual(rows);
    } finally {
      cleanup();
    }
  });

  test("recomputes is_admin from ADMIN_EMAIL for every user", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      handle.db
        .insert(users)
        .values([
          {
            id: "u-admin",
            googleSub: "sub-admin",
            email: "admin@example.com",
            createdAt: T0,
          },
          {
            id: "u-rider",
            googleSub: "sub-rider",
            email: "rider@example.com",
            isAdmin: true,
            createdAt: T0,
          },
        ])
        .run();

      ensureAdminBootstrap(handle.db, "admin@example.com", T0);

      const admins = handle.db
        .select({ id: users.id, isAdmin: users.isAdmin })
        .from(users)
        .all()
        .sort((a, b) => a.id.localeCompare(b.id));
      expect(admins).toEqual([
        { id: "u-admin", isAdmin: true },
        { id: "u-rider", isAdmin: false },
      ]);
    } finally {
      cleanup();
    }
  });

  test("restores the bootstrap row after an admin deletes it", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      ensureAdminBootstrap(handle.db, "admin@example.com", T0);
      handle.db
        .delete(allowedEmails)
        .where(eq(allowedEmails.email, "admin@example.com"))
        .run();
      expect(handle.db.select().from(allowedEmails).all()).toEqual([]);

      const result = ensureAdminBootstrap(handle.db, "admin@example.com", T1);
      expect(result.allowlistInserted).toBe(true);
      const rows = handle.db.select().from(allowedEmails).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.email).toBe("admin@example.com");
      expect(rows[0]?.source).toBe("bootstrap");
    } finally {
      cleanup();
    }
  });

  test("rejects an empty admin email", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      expect(() => ensureAdminBootstrap(handle.db, "   ")).toThrow();
    } finally {
      cleanup();
    }
  });
});

describe("loadConfig", () => {
  test("normalizes ADMIN_EMAIL and defaults it to null", () => {
    expect(loadConfig({}).adminEmail).toBeNull();
    expect(
      loadConfig({ ADMIN_EMAIL: " Boss@Example.COM " }).adminEmail,
    ).toBe("boss@example.com");
  });

  test("requires ADMIN_EMAIL in production only", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(ConfigError);
    expect(loadConfig({ NODE_ENV: "development" }).adminEmail).toBeNull();
    expect(
      loadConfig({
        NODE_ENV: "production",
        ADMIN_EMAIL: "Boss@Example.com",
        APP_ORIGIN: "https://talk.example.com",
        SESSION_IP_SALT: "s".repeat(32),
        GOOGLE_CLIENT_ID: "client-id",
        GOOGLE_CLIENT_SECRET: "client-secret",
      }).adminEmail,
    ).toBe("boss@example.com");
  });

  test("normalizes APP_ORIGIN and defaults it outside production", () => {
    expect(loadConfig({}).appOrigin).toBe("http://localhost:5173");
    expect(
      loadConfig({ APP_ORIGIN: "https://Talk.Example.com/path/" }).appOrigin,
    ).toBe("https://talk.example.com");
    expect(() => loadConfig({ APP_ORIGIN: "not a url" })).toThrow(ConfigError);
    expect(() => loadConfig({ APP_ORIGIN: "ftp://example.com" })).toThrow(
      ConfigError,
    );
  });

  test("requires Google credentials as a pair and in production", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        ADMIN_EMAIL: "boss@example.com",
        APP_ORIGIN: "https://talk.example.com",
        SESSION_IP_SALT: "s".repeat(32),
      }),
    ).toThrow(ConfigError);
    expect(() => loadConfig({ GOOGLE_CLIENT_ID: "id" })).toThrow(ConfigError);
    expect(() => loadConfig({ GOOGLE_CLIENT_SECRET: "secret" })).toThrow(
      ConfigError,
    );
    expect(
      loadConfig({
        GOOGLE_CLIENT_ID: "id",
        GOOGLE_CLIENT_SECRET: "secret",
      }).google,
    ).toEqual({ clientId: "id", clientSecret: "secret" });
    expect(loadConfig({}).google).toEqual({
      clientId: null,
      clientSecret: null,
    });
  });
});
