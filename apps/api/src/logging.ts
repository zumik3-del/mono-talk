import type { LogLevel } from "@mono-talk/shared";

/**
 * Structured JSON logging with secret redaction (design §11.4).
 *
 * A hand-rolled writer keeps the runtime dependency surface small; it emits the
 * same one-line JSON shape a logger library would. Redaction is recursive by
 * key name so a nested `{ request: { headers: { cookie } } }` cannot leak.
 */
export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

type LogMethod = (message: string, fields?: Record<string, unknown>) => void;

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** Keys whose values must never reach a log sink (design §11.4). */
const REDACTED_KEYS = new Set([
  "cookie",
  "set-cookie",
  "setcookie",
  "authorization",
  "token",
  "idtoken",
  "accesstoken",
  "refreshtoken",
  "password",
  "secret",
  "clientsecret",
]);

/** Suffix rules from design §11.4 (`*.token`), matched case-insensitively. */
const REDACTED_KEY_SUFFIXES = ["token"] as const;

function isRedactedKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    REDACTED_KEYS.has(normalized) ||
    REDACTED_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}

/** Returned when a secret appears at an unexpected nesting depth. */
export const REDACTED = "[REDACTED]";

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return "[TRUNCATED]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = isRedactedKey(key)
        ? REDACTED
        : redactValue(child, depth + 1);
    }
    return result;
  }
  return value;
}

/** Builds a JSON logger filtered by level; tests can pass a silent one. */
export function createLogger(
  level: LogLevel,
  sink: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): Logger {
  const threshold = LEVEL_WEIGHT[level];

  const write =
    (logLevel: LogLevel): LogMethod =>
    (message, fields) => {
      if (LEVEL_WEIGHT[logLevel] < threshold) {
        return;
      }
      const record = {
        time: new Date().toISOString(),
        level: logLevel,
        msg: message,
        ...(fields === undefined
          ? {}
          : (redactValue(fields) as Record<string, unknown>)),
      };
      sink(JSON.stringify(record));
    };

  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
}

/** Logger that drops every record; used by tests and as a safe default. */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
