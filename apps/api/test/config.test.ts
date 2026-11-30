import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../src/config";

/** Complete production environment minus the fields under test. */
function productionEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    NODE_ENV: "production",
    ADMIN_EMAIL: "boss@example.com",
    APP_ORIGIN: "https://talk.example.com",
    SESSION_IP_SALT: "s".repeat(32),
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: "client-secret",
    ...overrides,
  };
}

describe("production config guards", () => {
  test("rejects an http APP_ORIGIN in production", () => {
    expect(() =>
      loadConfig(productionEnv({ APP_ORIGIN: "http://talk.example.com" })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(productionEnv({ APP_ORIGIN: "https://talk.example.com" })),
    ).not.toThrow();
  });

  test("keeps http APP_ORIGIN valid outside production", () => {
    expect(
      loadConfig({ NODE_ENV: "development", APP_ORIGIN: "http://localhost:5173" })
        .appOrigin,
    ).toBe("http://localhost:5173");
  });

  test("requires SESSION_IP_SALT to be at least 32 characters in production", () => {
    expect(() =>
      loadConfig(productionEnv({ SESSION_IP_SALT: "s".repeat(31) })),
    ).toThrow(ConfigError);
    expect(
      loadConfig(productionEnv({ SESSION_IP_SALT: "s".repeat(32) }))
        .sessionIpSalt,
    ).toBe("s".repeat(32));
  });

  test("rejects the development SESSION_IP_SALT default in production", () => {
    expect(() =>
      loadConfig(productionEnv({ SESSION_IP_SALT: "mono-talk-dev-salt" })),
    ).toThrow(ConfigError);
  });

  test("refuses DEV_LOGIN_* when NODE_ENV=production, even with all other keys set", () => {
    const overridesList: Array<Record<string, string>> = [
      {
        DEV_LOGIN_EMAIL: "dev@example.com",
        DEV_LOGIN_PASSWORD: "dev-password",
      },
      { DEV_LOGIN_EMAIL: "dev@example.com" },
      { DEV_LOGIN_PASSWORD: "dev-password" },
    ];
    for (const overrides of overridesList) {
      expect(() => loadConfig(productionEnv(overrides))).toThrow(ConfigError);
    }
    // The untouched production environment still loads.
    expect(loadConfig(productionEnv()).devLogin).toBeNull();
  });
});

describe("DEV_LOGIN_* outside production", () => {
  test("is disabled when both variables are unset", () => {
    expect(loadConfig({ NODE_ENV: "test" }).devLogin).toBeNull();
  });

  test("is enabled when both variables are set", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        DEV_LOGIN_EMAIL: "dev@example.com",
        DEV_LOGIN_PASSWORD: "dev-password",
      }).devLogin,
    ).toEqual({ email: "dev@example.com", password: "dev-password" });
  });

  test("refuses a half-configured pair", () => {
    expect(() =>
      loadConfig({ NODE_ENV: "test", DEV_LOGIN_EMAIL: "dev@example.com" }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: "test", DEV_LOGIN_PASSWORD: "dev-password" }),
    ).toThrow(ConfigError);
  });
});
