import { defineConfig } from "@playwright/test";
import { audioFixturePath } from "./e2e/fixtures";

/**
 * Hands-free e2e against a real LiveKit server and fake media devices.
 *
 * Prerequisites:
 *   - a `livekit-server` binary on PATH, or LIVEKIT_SERVER_BIN pointing to it;
 *   - Chromium installed via `bunx --bun playwright install chromium`.
 *
 * The HTTP API is stubbed per page (see `e2e/api-routes.ts`), so no Google
 * OAuth credentials and no API process are needed.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:4173",
    permissions: ["microphone"],
    trace: "retain-on-failure",
    video: "off",
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${audioFixturePath()}`,
        "--autoplay-policy=no-user-gesture-required",
      ],
    },
  },
  webServer: {
    command: "bun run dev -- --host 127.0.0.1 --port 4173",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
