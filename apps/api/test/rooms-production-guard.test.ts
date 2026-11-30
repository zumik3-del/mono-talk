import { describe, expect, test } from "bun:test";
import type { AppDependencies } from "../src/app";
import { createApp } from "../src/app";
import { ConfigError, loadConfig, type ApiConfig } from "../src/config";
import { noopRevocationHook } from "../src/auth/revocation";
import { createMigratedDatabase } from "./support/database";

/** A production-valid LiveKit configuration (32+ char HS256 secret). */
const LIVEKIT_ENV = {
  LIVEKIT_URL: "wss://livekit.example.com:7880",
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

/** Builds a production app and returns the ConfigError the guard raised. */
function productionGuardError(env: Record<string, string>): ConfigError {
  const temp = createMigratedDatabase();
  try {
    return configError(() =>
      createApp(baseDeps(productionConfig(env), temp.handle, true)),
    );
  } finally {
    temp.cleanup();
  }
}

/** Builds the app and asserts it answers /healthz with 200. */
async function expectStarts(
  config: ApiConfig,
  production: boolean,
): Promise<void> {
  const temp = createMigratedDatabase();
  try {
    const app = createApp(baseDeps(config, temp.handle, production));
    const response = await app.handle(
      new Request(`${config.appOrigin}/healthz`),
    );
    expect(response.status).toBe(200);
  } finally {
    temp.cleanup();
  }
}

describe("production LiveKit guard", () => {
  test("production refuses to start without LiveKit configuration", () => {
    const error = productionGuardError({});
    expect(error.key).toBe("LIVEKIT_URL");
    expect(error.message).toContain("LiveKit is required in production");
  });

  test("production refuses the compose default LiveKit api key", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_API_KEY: "devkey",
    });
    expect(error.key).toBe("LIVEKIT_API_KEY");
    expect(error.message).toContain("development default");
  });

  test("production refuses the compose default LiveKit api secret", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_API_SECRET: "secret",
    });
    expect(error.key).toBe("LIVEKIT_API_SECRET");
    expect(error.message).toContain("development default");
  });

  test("production refuses a LiveKit api secret shorter than 32 characters", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_API_SECRET: "0123456789abcdef0123456789abcde",
    });
    expect(error.key).toBe("LIVEKIT_API_SECRET");
    expect(error.message).toContain("at least 32 characters");
  });

  test("production refuses a LIVEKIT_URL that is not a URL", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_URL: "livekit-7880",
    });
    expect(error.key).toBe("LIVEKIT_URL");
    expect(error.message).toContain("expected an absolute ws(s) URL");
  });

  test("production refuses a LIVEKIT_URL with a non-websocket scheme", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_URL: "https://livekit.example.com",
    });
    expect(error.key).toBe("LIVEKIT_URL");
    expect(error.message).toContain("expected a ws(s) URL");
  });

  test("production refuses a public ws:// LIVEKIT_URL", () => {
    const error = productionGuardError({
      ...LIVEKIT_ENV,
      LIVEKIT_URL: "ws://livekit.example.com:7880",
    });
    expect(error.key).toBe("LIVEKIT_URL");
    expect(error.message).toContain("must use wss for a public host");
  });

  test("production accepts the internal compose ws:// LIVEKIT_URL", async () => {
    // The api-to-livekit hop stays on the compose network; only a public
    // host must be TLS (design §2, §9).
    await expectStarts(
      productionConfig({ ...LIVEKIT_ENV, LIVEKIT_URL: "ws://livekit:7880" }),
      true,
    );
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
    await expectStarts(productionConfig(LIVEKIT_ENV), true);
  });

  test("non-production may start without LiveKit configuration", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      ADMIN_EMAIL: "admin@example.com",
      APP_ORIGIN: "http://localhost:5173",
      SESSION_IP_SALT: "test-salt",
    });
    await expectStarts(config, false);
  });

  test("non-production keeps accepting the development LiveKit defaults", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      ADMIN_EMAIL: "admin@example.com",
      APP_ORIGIN: "http://localhost:5173",
      SESSION_IP_SALT: "test-salt",
      LIVEKIT_URL: "ws://livekit:7880",
      LIVEKIT_API_KEY: "devkey",
      LIVEKIT_API_SECRET: "secret",
    });
    await expectStarts(config, false);
  });
});
