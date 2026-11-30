/**
 * Environment variable names consumed by the API and the deploy tooling.
 *
 * Both sides import these names so a rename breaks compilation instead of
 * silently splitting the contract.
 */
export const CONFIG_KEYS = {
  host: "HOST",
  port: "PORT",
  databasePath: "DATABASE_PATH",
  logLevel: "LOG_LEVEL",
  livekitUrl: "LIVEKIT_URL",
  livekitApiKey: "LIVEKIT_API_KEY",
  livekitApiSecret: "LIVEKIT_API_SECRET",
} as const;

export type ConfigKey = (typeof CONFIG_KEYS)[keyof typeof CONFIG_KEYS];

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];
