import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { ApiErrorBody, HealthResponse } from "@mono-talk/shared";
import { REQUEST_ID_HEADER } from "@mono-talk/shared";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import * as schema from "../src/db/schema";

const sqlite = new Database(":memory:");
const app = createApp({
  version: "9.9.9-test",
  uptime: () => 12.9,
  database: {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close: () => sqlite.close(),
  },
  config: loadConfig({}),
});

afterAll(() => {
  sqlite.close();
});

describe("GET /healthz", () => {
  test("returns status, version and whole-second uptime", async () => {
    const response = await app.handle(
      new Request("http://localhost/healthz"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get(REQUEST_ID_HEADER)).not.toBeNull();
    const body = (await response.json()) as HealthResponse;
    expect(body).toEqual({ status: "ok", version: "9.9.9-test", uptime: 12 });
  });
});

describe("error envelope", () => {
  test("maps an unknown route to NOT_FOUND", async () => {
    const response = await app.handle(
      new Request("http://localhost/no-such-route"),
    );

    expect(response.status).toBe(404);
    const body = (await response.json()) as ApiErrorBody;
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.requestId.length).toBeGreaterThan(0);
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe(
      body.error.requestId,
    );
  });
});
