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

export interface ApiConfig {
  readonly host: string;
  readonly port: number;
  /** Absolute or cwd-relative path of the SQLite file. */
  readonly databasePath: string;
  readonly logLevel: LogLevel;
  /** Lowercased ADMIN_EMAIL; null outside production when unset (bootstrap skipped). */
  readonly adminEmail: string | null;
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
} as const satisfies {
  host: string;
  port: number;
  databasePath: string;
  logLevel: LogLevel;
};

function readString(env: Environment, key: ConfigKey): string | null {
  const raw = env[key];
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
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
  if (
    adminEmail === null &&
    readString(env, CONFIG_KEYS.nodeEnv) === "production"
  ) {
    throw new ConfigError(
      CONFIG_KEYS.adminEmail,
      `is required when ${CONFIG_KEYS.nodeEnv}=production`,
    );
  }

  return adminEmail;
}

/** Parses and validates configuration from the given environment. */
export function loadConfig(env: Environment = process.env): ApiConfig {
  return Object.freeze({
    host: readString(env, CONFIG_KEYS.host) ?? DEFAULTS.host,
    port: readPort(env),
    databasePath:
      readString(env, CONFIG_KEYS.databasePath) ?? DEFAULTS.databasePath,
    logLevel: readLogLevel(env),
    adminEmail: readAdminEmail(env),
    livekit: Object.freeze(readLiveKitConfig(env)),
  });
}
