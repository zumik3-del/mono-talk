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
  /** Standard Node/Bun environment marker; production requires ADMIN_EMAIL. */
  nodeEnv: "NODE_ENV",
  /** Email that owns admin rights; see design §3.3. */
  adminEmail: "ADMIN_EMAIL",
  /** Public origin of the PWA, used for CSRF origin checks (design §6.4). */
  appOrigin: "APP_ORIGIN",
  googleClientId: "GOOGLE_CLIENT_ID",
  googleClientSecret: "GOOGLE_CLIENT_SECRET",
  /** Salt for hashing session IPs and emails in logs (design §11.4). */
  sessionIpSalt: "SESSION_IP_SALT",
} as const;

export type ConfigKey = (typeof CONFIG_KEYS)[keyof typeof CONFIG_KEYS];

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];
