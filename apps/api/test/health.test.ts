import { describe, expect, test } from "bun:test";
import type { HealthResponse } from "@mono-talk/shared";
import { createApp } from "../src/app";

describe("GET /healthz", () => {
  test("returns status, version and whole-second uptime", async () => {
    const app = createApp({ version: "9.9.9-test", uptime: () => 12.9 });

    const response = await app.handle(
      new Request("http://localhost/healthz"),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as HealthResponse;
    expect(body).toEqual({ status: "ok", version: "9.9.9-test", uptime: 12 });
  });
});
