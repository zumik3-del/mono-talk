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
      // The optional second pair is refused on its own as well.
      {
        DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
        DEV_LOGIN_SECOND_PASSWORD: "dev-password-2",
      },
      { DEV_LOGIN_SECOND_EMAIL: "dev2@example.com" },
      { DEV_LOGIN_SECOND_PASSWORD: "dev-password-2" },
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
        APP_ORIGIN: "https://talk.example.com",
        SESSION_IP_SALT: "s".repeat(32),
        DEV_LOGIN_EMAIL: "dev@example.com",
        DEV_LOGIN_PASSWORD: "dev-password",
      }).devLogin,
    ).toEqual({
      accounts: [{ email: "dev@example.com", password: "dev-password" }],
    });
  });

  test("adds the optional second pair after the primary one", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        APP_ORIGIN: "https://talk.example.com",
        SESSION_IP_SALT: "s".repeat(32),
        DEV_LOGIN_EMAIL: "dev@example.com",
        DEV_LOGIN_PASSWORD: "dev-password",
        DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
        DEV_LOGIN_SECOND_PASSWORD: "dev-password-2",
      }).devLogin,
    ).toEqual({
      accounts: [
        { email: "dev@example.com", password: "dev-password" },
        { email: "dev2@example.com", password: "dev-password-2" },
      ],
    });
  });

  test("enables the feature when only the second pair is set", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        APP_ORIGIN: "https://talk.example.com",
        SESSION_IP_SALT: "s".repeat(32),
        DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
        DEV_LOGIN_SECOND_PASSWORD: "dev-password-2",
      }).devLogin,
    ).toEqual({
      accounts: [{ email: "dev2@example.com", password: "dev-password-2" }],
    });
  });

  test("treats empty/whitespace values as unset for both pairs", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        DEV_LOGIN_EMAIL: "  ",
        DEV_LOGIN_PASSWORD: " ",
        DEV_LOGIN_SECOND_EMAIL: "\t",
        DEV_LOGIN_SECOND_PASSWORD: "",
      }).devLogin,
    ).toBeNull();
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
        DEV_LOGIN_SECOND_PASSWORD: "   ",
      }),
    ).toThrow(ConfigError);
  });

  test("refuses a half-configured pair", () => {
    expect(() =>
      loadConfig({ NODE_ENV: "test", DEV_LOGIN_EMAIL: "dev@example.com" }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: "test", DEV_LOGIN_PASSWORD: "dev-password" }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
      }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        DEV_LOGIN_SECOND_PASSWORD: "dev-password-2",
      }),
    ).toThrow(ConfigError);
  });
});

describe("DEV_LOGIN_* deployment guards", () => {
  /**
   * A dev-login pair makes the deployment-strength secrets mandatory without
   * NODE_ENV=production; `NODE_ENV` is deliberately absent from these fixtures.
   */
  const STRICT_ENV = {
    APP_ORIGIN: "https://talk.example.com",
    SESSION_IP_SALT: "s".repeat(32),
  } as const;
  const DEV_LOGIN_PAIR = {
    DEV_LOGIN_EMAIL: "dev@example.com",
    DEV_LOGIN_PASSWORD: "dev-password",
  } as const;
  const SECOND_PAIR = {
    DEV_LOGIN_SECOND_EMAIL: "dev2@example.com",
    DEV_LOGIN_SECOND_PASSWORD: "dev-password-2",
  } as const;

  function devLoginEnv(
    overrides: Record<string, string>,
  ): Record<string, string> {
    return { ...STRICT_ENV, ...DEV_LOGIN_PAIR, ...overrides };
  }

  function errorFrom(env: Record<string, string>): ConfigError {
    try {
      loadConfig(env);
    } catch (error) {
      if (error instanceof ConfigError) {
        return error;
      }
      throw error;
    }
    throw new Error("expected ConfigError");
  }

  test("requires an https APP_ORIGIN when a pair is configured", () => {
    const error = errorFrom(
      devLoginEnv({ APP_ORIGIN: "http://talk.example.com" }),
    );
    expect(error.key).toBe("APP_ORIGIN");
    expect(error.message).toContain(
      "must use https when a DEV_LOGIN_* pair is configured",
    );
    expect(loadConfig(devLoginEnv({})).appOrigin).toBe(
      "https://talk.example.com",
    );
  });

  test("requires the production SESSION_IP_SALT length when a pair is configured", () => {
    expect(errorFrom(devLoginEnv({ SESSION_IP_SALT: "s".repeat(31) })).key).toBe(
      "SESSION_IP_SALT",
    );
    // The development default is shorter than the minimum and fails as well.
    expect(() =>
      loadConfig(devLoginEnv({ SESSION_IP_SALT: "mono-talk-dev-salt" })),
    ).toThrow(ConfigError);
    expect(loadConfig(devLoginEnv({})).sessionIpSalt).toBe("s".repeat(32));
  });

  test("applies the guards to the second pair alone and with NODE_ENV unset", () => {
    expect(() =>
      loadConfig({
        ...STRICT_ENV,
        APP_ORIGIN: "http://localhost:5173",
        ...SECOND_PAIR,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...STRICT_ENV, SESSION_IP_SALT: "short", ...SECOND_PAIR }),
    ).toThrow(ConfigError);
  });

  test("starts with correct values and NODE_ENV unset", () => {
    const config = loadConfig(devLoginEnv({}));
    expect(config.appOrigin).toBe("https://talk.example.com");
    expect(config.sessionIpSalt).toBe("s".repeat(32));
    expect(config.devLogin).toEqual({
      accounts: [{ email: "dev@example.com", password: "dev-password" }],
    });
  });

  test("leaves the development defaults in place without a dev-login pair", () => {
    const config = loadConfig({
      APP_ORIGIN: "http://localhost:5173",
      SESSION_IP_SALT: "mono-talk-dev-salt",
    });
    expect(config.appOrigin).toBe("http://localhost:5173");
    expect(config.sessionIpSalt).toBe("mono-talk-dev-salt");
    expect(config.devLogin).toBeNull();
  });
});
