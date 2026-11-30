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
});
