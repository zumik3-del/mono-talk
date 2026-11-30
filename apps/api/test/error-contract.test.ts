import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  ApiError,
  ERROR_MESSAGES,
  REQUEST_ID_HEADER,
  type ApiErrorBody,
} from "@mono-talk/shared";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import * as schema from "../src/db/schema";
import { createLogger } from "../src/logging";

const sqlite = new Database(":memory:");

const app = createApp({
  version: "9.9.9-test",
  uptime: () => 0,
  database: {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close: () => sqlite.close(),
  },
  config: loadConfig({}),
})
  .get("/test/room-full", () => {
    throw new ApiError("ROOM_FULL");
  })
  .get("/test/rate-limited", () => {
    throw new ApiError("RATE_LIMITED", [
      { path: "/", message: "slow down" },
    ]);
  });

afterAll(() => {
  sqlite.close();
});

describe("ApiError handling", () => {
  test("maps ROOM_FULL to a 409 envelope with the request id", async () => {
    const response = await app.handle(
      new Request("http://localhost/test/room-full"),
    );

    expect(response.status).toBe(409);
    const body = (await response.json()) as ApiErrorBody;
    expect(body.error.code).toBe("ROOM_FULL");
    expect(body.error.message).toBe(ERROR_MESSAGES.ROOM_FULL);
    expect(body.error.requestId.length).toBeGreaterThan(0);
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe(
      body.error.requestId,
    );
    expect(body.error.details).toBeUndefined();
  });

  test("maps RATE_LIMITED to 429 and forwards validation details", async () => {
    const response = await app.handle(
      new Request("http://localhost/test/rate-limited"),
    );

    expect(response.status).toBe(429);
    const body = (await response.json()) as ApiErrorBody;
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.details).toEqual([
      { path: "/", message: "slow down" },
    ]);
  });

  test("logs an unhandled error through the structured logger with the request id", async () => {
    const lines: string[] = [];
    const logger = createLogger("error", (line) => {
      lines.push(line);
    });
    const failing = createApp({
      version: "9.9.9-test",
      uptime: () => 0,
      database: {
        sqlite,
        db: drizzle(sqlite, { schema }),
        close: () => {},
      },
      config: loadConfig({}),
      logger,
    }).get("/test/unhandled", () => {
      throw new Error("boom");
    });

    const response = await failing.handle(
      new Request("http://localhost/test/unhandled"),
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as ApiErrorBody;
    expect(body.error.code).toBe("INTERNAL");

    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record["level"]).toBe("error");
    expect(record["msg"]).toBe("api.unhandled_error");
    expect(record["requestId"]).toBe(body.error.requestId);
    expect(record["error"]).toEqual({ name: "Error", message: "boom" });
  });
});
