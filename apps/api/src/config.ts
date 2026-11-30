import {
  CONFIG_KEYS,
  LOG_LEVELS,
  type ConfigKey,
  type LogLevel,
} from "@mono-talk/shared";

/**
 * Typed runtime configuration.
 *
 * The environment is the only source of truth; defaults keep local
 * development and `docker compose config` working without a .env file.
 */
export interface LiveKitConfig {
  /** WebSocket URL of the LiveKit server, e.g. ws://livekit:7880. */
  readonly url: string | null;
  /** API key for signing participant tokens (not used yet). */
  readonly apiKey: string | null;
  /** API secret for signing participant tokens (not used yet). */
  readonly apiSecret: string | null;
}

export interface GoogleConfig {
  /** OAuth client id; public by design, sent to the browser. */
  readonly clientId: string | null;
  /** OAuth client secret; server-only (design §11.1). */
  readonly clientSecret: string | null;
}

/**
 * One test-only local login account.
 *
 * Both values come from the environment and are only honoured outside
 * production; the password is never logged or stored. A login only succeeds
 * for the exact configured email, which must also be on the allowlist.
 */
export interface DevLoginAccount {
  readonly email: string;
  readonly password: string;
}

/**
 * Test-only local login credentials.
 *
 * Exists so a fresh deployment can be exercised in a browser before Google
 * OAuth is registered. Either pair can be omitted; configuring the optional
 * second account allows a real two-party call from two devices, because
 * LiveKit identity is the user id.
 *
 * Configuring any pair also requires deployment-strength secrets, regardless
 * of NODE_ENV: `APP_ORIGIN` must be https and `SESSION_IP_SALT` must meet the
 * production minimum (see `loadConfig`). The LiveKit production assertion
 * (`assertProductionLiveKit` in rooms/livekit.ts) remains tied to
 * `NODE_ENV=production` on purpose: dev login exists to make a fresh
 * deployment testable before Google OAuth, where a local compose stack
 * legitimately runs without LiveKit at all (README: "never needs LiveKit"), so
 * demanding the credentials would defeat the feature. Still unenforced when a
 * pair is configured without `NODE_ENV=production`: LiveKit must be present,
 * must not use the public development key/secret, its secret must be at least
 * 32 characters, a public host needs `wss:`, and the revocation hook may be
 * the auth no-op. A publicly reachable host that enables the test login must
 * therefore have LIVEKIT_URL/API_KEY/API_SECRET reviewed by hand; only the
 * origin and salt checks below are enforced automatically.
 */
export interface DevLoginConfig {
  /** Configured accounts; the primary pair first, then the optional second. */
  readonly accounts: readonly DevLoginAccount[];
}

/** Env names for the test-only local login (deliberately not in CONFIG_KEYS). */
export const DEV_LOGIN_EMAIL_KEY = "DEV_LOGIN_EMAIL";
export const DEV_LOGIN_PASSWORD_KEY = "DEV_LOGIN_PASSWORD";
export const DEV_LOGIN_SECOND_EMAIL_KEY = "DEV_LOGIN_SECOND_EMAIL";
export const DEV_LOGIN_SECOND_PASSWORD_KEY = "DEV_LOGIN_SECOND_PASSWORD";

export interface ApiConfig {
  readonly host: string;
  readonly port: number;
  /** Absolute or cwd-relative path of the SQLite file. */
  readonly databasePath: string;
  readonly logLevel: LogLevel;
  /** Lowercased ADMIN_EMAIL; null outside production when unset (bootstrap skipped). */
  readonly adminEmail: string | null;
  /** Public origin of the PWA; Origin/CSRF checks compare against it (design §6.4). */
  readonly appOrigin: string;
  /** Salt for hashing IPs and emails before logging (design §11.4). */
  readonly sessionIpSalt: string;
  readonly google: GoogleConfig;
  /**
   * Test-only local login; null when unset (production refuses the keys).
   * Configuring any pair also enforces deployment-strength APP_ORIGIN and
   * SESSION_IP_SALT (see `loadConfig`).
   */
  readonly devLogin: DevLoginConfig | null;
  readonly livekit: LiveKitConfig;
}

export type Environment = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  readonly key: string;

  constructor(key: string, reason: string) {
    super(`${key}: ${reason}`);
    this.name = "ConfigError";
    this.key = key;
  }
}

const DEFAULTS = {
  host: "0.0.0.0",
  port: 3000,
  databasePath: "./data/mono-talk.db",
  logLevel: "info",
  /** Vite dev server origin; production must set APP_ORIGIN explicitly. */
  appOrigin: "http://localhost:5173",
  /** Dev-only salt; production must set SESSION_IP_SALT explicitly. */
  sessionIpSalt: "mono-talk-dev-salt",
} as const satisfies {
  host: string;
  port: number;
  databasePath: string;
  logLevel: LogLevel;
  appOrigin: string;
  sessionIpSalt: string;
};

function isProduction(env: Environment): boolean {
  return readString(env, CONFIG_KEYS.nodeEnv) === "production";
}

/**
 * Reason why deployment-strength secrets are mandatory, or null when the
 * development defaults are acceptable.
 *
 * `NODE_ENV=production` is the normal case. A configured `DEV_LOGIN_*` pair
 * additionally requires them: the test login turns the process into a password
 * login that a deployed host exposes to the internet, so a weak
 * `SESSION_IP_SALT` or an http `APP_ORIGIN` must not slip through merely
 * because `NODE_ENV` is not production.
 */
function deploymentReason(
  env: Environment,
  devLoginEnabled: boolean,
): string | null {
  if (isProduction(env)) {
    return `${CONFIG_KEYS.nodeEnv}=production`;
  }
  if (devLoginEnabled) {
    return "a DEV_LOGIN_* pair is configured";
  }
  return null;
}

function readString(env: Environment, key: string): string | null {
  const raw = env[key];
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function readRequired(
  env: Environment,
  key: ConfigKey,
  fallback: string,
): string {
  const value = readString(env, key);
  if (value === null) {
    if (isProduction(env)) {
      throw new ConfigError(
        key,
        `is required when ${CONFIG_KEYS.nodeEnv}=production`,
      );
    }
    return fallback;
  }
  return value;
}

function readPort(env: Environment): number {
  const raw = readString(env, CONFIG_KEYS.port);
  if (raw === null) {
    return DEFAULTS.port;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new ConfigError(
      CONFIG_KEYS.port,
      `expected an integer between 1 and 65535, got "${raw}"`,
    );
  }
  return parsed;
}

function readLogLevel(env: Environment): LogLevel {
  const raw = readString(env, CONFIG_KEYS.logLevel);
  if (raw === null) {
    return DEFAULTS.logLevel;
  }
  const match = LOG_LEVELS.find((level) => level === raw);
  if (match === undefined) {
    throw new ConfigError(
      CONFIG_KEYS.logLevel,
      `expected one of ${LOG_LEVELS.join(" | ")}, got "${raw}"`,
    );
  }
  return match;
}

function readAppOrigin(env: Environment, strictReason: string | null): string {
  const raw = readRequired(env, CONFIG_KEYS.appOrigin, DEFAULTS.appOrigin);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(
      CONFIG_KEYS.appOrigin,
      `expected an absolute http(s) URL, got "${raw}"`,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigError(
      CONFIG_KEYS.appOrigin,
      `expected an http(s) origin, got "${raw}"`,
    );
  }
  // A browser PWA with __Host-/Secure cookies must be served over TLS; an
  // http origin in production would silently break the session cookies. The
  // dev login is a password login on a publicly reachable host, so it demands
  // the same https origin even outside production.
  if (strictReason !== null && parsed.protocol !== "https:") {
    throw new ConfigError(
      CONFIG_KEYS.appOrigin,
      `must use https when ${strictReason}, got "${raw}"`,
    );
  }
  // Origins never carry a path, query or trailing slash (design §6.4).
  return parsed.origin;
}

/** Minimum SESSION_IP_SALT length in production (design §11.4). */
export const MIN_SESSION_IP_SALT_LENGTH = 32;

function readSessionIpSalt(
  env: Environment,
  strictReason: string | null,
): string {
  const value = readRequired(
    env,
    CONFIG_KEYS.sessionIpSalt,
    DEFAULTS.sessionIpSalt,
  );
  if (isProduction(env)) {
    if (value === DEFAULTS.sessionIpSalt) {
      throw new ConfigError(
        CONFIG_KEYS.sessionIpSalt,
        `must not use the development default when ${CONFIG_KEYS.nodeEnv}=production`,
      );
    }
  }
  // The dev login requires the production minimum as well; the development
  // default is shorter than the minimum, so it is refused by this check too.
  if (strictReason !== null && value.length < MIN_SESSION_IP_SALT_LENGTH) {
    throw new ConfigError(
      CONFIG_KEYS.sessionIpSalt,
      `must be at least ${MIN_SESSION_IP_SALT_LENGTH} characters when ${strictReason}`,
    );
  }
  return value;
}

function readGoogleConfig(env: Environment): GoogleConfig {
  const clientId = readString(env, CONFIG_KEYS.googleClientId);
  const clientSecret = readString(env, CONFIG_KEYS.googleClientSecret);

  if ((clientId === null) !== (clientSecret === null)) {
    throw new ConfigError(
      CONFIG_KEYS.googleClientId,
      `${CONFIG_KEYS.googleClientId} and ${CONFIG_KEYS.googleClientSecret} must be set together`,
    );
  }

  if (clientId === null && isProduction(env)) {
    throw new ConfigError(
      CONFIG_KEYS.googleClientId,
      `is required when ${CONFIG_KEYS.nodeEnv}=production`,
    );
  }

  return { clientId, clientSecret };
}

function readDevLoginPair(
  env: Environment,
  emailKey: string,
  passwordKey: string,
): DevLoginAccount | null {
  const email = readString(env, emailKey);
  const password = readString(env, passwordKey);

  // Test-only credentials must never be present in a production process:
  // refuse to start instead of silently ignoring or exposing them. Checked per
  // pair so the second pair is refused even when the first one is unset.
  if (isProduction(env) && (email !== null || password !== null)) {
    throw new ConfigError(
      emailKey,
      `${emailKey} and ${passwordKey} must not be set when ${CONFIG_KEYS.nodeEnv}=production`,
    );
  }

  if ((email === null) !== (password === null)) {
    throw new ConfigError(
      emailKey,
      `${emailKey} and ${passwordKey} must be set together`,
    );
  }

  if (email === null || password === null) {
    return null;
  }

  return { email, password };
}

function readDevLoginConfig(env: Environment): DevLoginConfig | null {
  const primary = readDevLoginPair(
    env,
    DEV_LOGIN_EMAIL_KEY,
    DEV_LOGIN_PASSWORD_KEY,
  );
  const second = readDevLoginPair(
    env,
    DEV_LOGIN_SECOND_EMAIL_KEY,
    DEV_LOGIN_SECOND_PASSWORD_KEY,
  );

  const accounts = [primary, second].filter(
    (account): account is DevLoginAccount => account !== null,
  );
  if (accounts.length === 0) {
    return null;
  }

  return { accounts };
}

function readLiveKitConfig(env: Environment): LiveKitConfig {
  const url = readString(env, CONFIG_KEYS.livekitUrl);
  const apiKey = readString(env, CONFIG_KEYS.livekitApiKey);
  const apiSecret = readString(env, CONFIG_KEYS.livekitApiSecret);

  if ((apiKey === null) !== (apiSecret === null)) {
    throw new ConfigError(
      CONFIG_KEYS.livekitApiKey,
      `${CONFIG_KEYS.livekitApiKey} and ${CONFIG_KEYS.livekitApiSecret} must be set together`,
    );
  }

  return { url, apiKey, apiSecret };
}

function readAdminEmail(env: Environment): string | null {
  const raw = readString(env, CONFIG_KEYS.adminEmail);
  const adminEmail = raw === null ? null : raw.toLowerCase();

  // Production has no safe default for the single admin: a missing value
  // would silently leave the allowlist without its bootstrap row.
  if (adminEmail === null && isProduction(env)) {
    throw new ConfigError(
      CONFIG_KEYS.adminEmail,
      `is required when ${CONFIG_KEYS.nodeEnv}=production`,
    );
  }

  return adminEmail;
}

/** Parses and validates configuration from the given environment. */
export function loadConfig(env: Environment = process.env): ApiConfig {
  const devLogin = readDevLoginConfig(env);
  const strictReason = deploymentReason(env, devLogin !== null);
  return Object.freeze({
    host: readString(env, CONFIG_KEYS.host) ?? DEFAULTS.host,
    port: readPort(env),
    databasePath:
      readString(env, CONFIG_KEYS.databasePath) ?? DEFAULTS.databasePath,
    logLevel: readLogLevel(env),
    adminEmail: readAdminEmail(env),
    appOrigin: readAppOrigin(env, strictReason),
    sessionIpSalt: readSessionIpSalt(env, strictReason),
    google: Object.freeze(readGoogleConfig(env)),
    devLogin:
      devLogin === null
        ? null
        : Object.freeze({
            accounts: Object.freeze(
              devLogin.accounts.map((account) => Object.freeze(account)),
            ),
          }),
    livekit: Object.freeze(readLiveKitConfig(env)),
  });
}
