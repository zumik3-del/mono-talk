import { describe, expect, test } from "bun:test";
import { createLogger, REDACTED } from "../src/logging";

describe("structured logging", () => {
  test("redacts cookies, authorization and token fields recursively", () => {
    const lines: string[] = [];
    const logger = createLogger("info", (line) => {
      lines.push(line);
    });

    logger.info("auth.test", {
      cookie: "__Host-mt_session=secret",
      headers: { authorization: "Bearer secret", accept: "application/json" },
      nested: { token: "abc", idToken: "def", safe: "keep" },
      emailHash: "deadbeef",
    });

    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record["level"]).toBe("info");
    expect(record["msg"]).toBe("auth.test");
    expect(record["cookie"]).toBe(REDACTED);
    expect(record["headers"]).toEqual({
      authorization: REDACTED,
      accept: "application/json",
    });
    expect(record["nested"]).toEqual({
      token: REDACTED,
      idToken: REDACTED,
      safe: "keep",
    });
    expect(record["emailHash"]).toBe("deadbeef");
  });

  test("drops records below the configured level", () => {
    const lines: string[] = [];
    const logger = createLogger("warn", (line) => {
      lines.push(line);
    });
    logger.debug("debug", {});
    logger.info("info", {});
    logger.warn("warn", {});
    logger.error("error", {});
    expect(lines.map((line) => JSON.parse(line)["msg"])).toEqual([
      "warn",
      "error",
    ]);
  });
});
