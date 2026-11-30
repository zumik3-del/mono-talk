import { describe, expect, test } from "bun:test";
import type { AppDependencies } from "../src/app";
import { createApp } from "../src/app";
import { ConfigError, loadConfig, type ApiConfig } from "../src/config";
import { noopRevocationHook } from "../src/auth/revocation";
import { createMigratedDatabase } from "./support/database";

const LIVEKIT_ENV = {
  LIVEKIT_URL: "ws://livekit.invalid:7880",
  LIVEKIT_API_KEY: "test-livekit-key",
  LIVEKIT_API_SECRET: "test-livekit-secret-0123456789abcdef",
};

function productionConfig(extra: Record<string, string> = {}): ApiConfig {
  return loadConfig({
    NODE_ENV: "production",
    ADMIN_EMAIL: "admin@example.com",
    APP_ORIGIN: "https://talk.example",
    SESSION_IP_SALT: "0123456789abcdef0123456789abcdef",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    ...extra,
  });
}

function baseDeps(
  config: ApiConfig,
  database: AppDependencies["database"],
  production: boolean,
): AppDependencies {
  return { version: "test", uptime: () => 0, database, config, production };
}

function configError(action: () => unknown): ConfigError {
  try {
    action();
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected ConfigError");
}

describe("production LiveKit guard", () => {
  test("production refuses to start without LiveKit configuration", () => {
    const temp = createMigratedDatabase();
    try {
      const error = configError(() =>
        createApp(
          baseDeps(productionConfig(), temp.handle, true),
        ),
      );
      expect(error.key).toBe("LIVEKIT_URL");
      expect(error.message).toContain("LiveKit is required in production");
    } finally {
      temp.cleanup();
    }
  });

  test("production refuses to start with the auth no-op revocation hook", () => {
    const temp = createMigratedDatabase();
    try {
      const error = configError(() =>
        createApp({
          ...baseDeps(productionConfig(LIVEKIT_ENV), temp.handle, true),
          auth: { revocation: noopRevocationHook },
        }),
      );
      expect(error.key).toBe("LIVEKIT_API_SECRET");
      expect(error.message).toContain("real RevocationHook");
    } finally {
      temp.cleanup();
    }
  });

  test("production starts with LiveKit configured and the real revocation hook", async () => {
    const temp = createMigratedDatabase();
    try {
      const app = createApp(
        baseDeps(productionConfig(LIVEKIT_ENV), temp.handle, true),
      );
      const response = await app.handle(
        new Request("https://talk.example/healthz"),
      );
      expect(response.status).toBe(200);
    } finally {
      temp.cleanup();
    }
  });

  test("non-production may start without LiveKit configuration", async () => {
    const temp = createMigratedDatabase();
    try {
      const config = loadConfig({
        NODE_ENV: "test",
        ADMIN_EMAIL: "admin@example.com",
        APP_ORIGIN: "http://localhost:5173",
        SESSION_IP_SALT: "test-salt",
      });
      const app = createApp(baseDeps(config, temp.handle, false));
      const response = await app.handle(
        new Request("http://localhost:5173/healthz"),
      );
      expect(response.status).toBe(200);
    } finally {
      temp.cleanup();
    }
  });
});
