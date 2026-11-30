import { expect, test, type Page } from "@playwright/test";
import { installApiRoutes, type JoinMode } from "./api-routes";
import { E2E_ROOM_ID, startLiveKit, stopLiveKit } from "./fixtures";

declare global {
  interface Window {
    __monoTalkOutboundAudioBytes?: () => Promise<number>;
  }
}

/**
 * Hands-free e2e (design §12.2).
 *
 * Chromium runs with fake media devices and a looping tone/silence fixture, so
 * the assertions need no ears: the transmit indicator reflects the real VAD,
 * and `outbound-rtp.bytesSent` proves the muted track actually opened on the
 * wire.
 */

let joinMode: JoinMode = "ok";

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  joinMode = "ok";
  await page.addInitScript(() => {
    localStorage.setItem("mono-talk.locale", "en");
    const connections: RTCPeerConnection[] = [];
    const Original = window.RTCPeerConnection;
    const Patched = function (
      this: RTCPeerConnection,
      ...args: ConstructorParameters<typeof RTCPeerConnection>
    ): RTCPeerConnection {
      const connection = new Original(...args);
      connections.push(connection);
      return connection;
    } as unknown as typeof RTCPeerConnection;
    Patched.prototype = Original.prototype;
    window.RTCPeerConnection = Patched;
    window.__monoTalkOutboundAudioBytes = async (): Promise<number> => {
      let total = 0;
      for (const connection of connections) {
        const stats = await connection.getStats();
        stats.forEach((report) => {
          if (
            report.type === "outbound-rtp" &&
            report.kind === "audio" &&
            typeof report.bytesSent === "number"
          ) {
            total += report.bytesSent;
          }
        });
      }
      return total;
    };
  });
  await installApiRoutes(page, () => joinMode);
});

async function openRooms(page: Page): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Rooms", level: 2 }),
  ).toBeVisible();
}

async function joinRoom(page: Page): Promise<void> {
  await openRooms(page);
  await page.getByTestId(`room-${E2E_ROOM_ID}`).click();
  await expect(page.getByTestId("join-button")).toBeVisible();
  await page.getByTestId("join-button").click();
  await expect(page.getByTestId("transmit-indicator")).toBeVisible({
    timeout: 20_000,
  });
}

async function outboundBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    if (window.__monoTalkOutboundAudioBytes === undefined) {
      return 0;
    }
    return window.__monoTalkOutboundAudioBytes();
  });
}

test("join, speech opens transmission, silence closes it and mute latches", async ({
  page,
}) => {
  await joinRoom(page);
  const indicator = page.getByTestId("transmit-indicator");

  // The fixture starts with a 3 s tone and the gate needs 40 ms of it.
  await expect(indicator).toHaveAttribute("data-state", /Open|Hangover/, {
    timeout: 15_000,
  });

  const before = await outboundBytes(page);
  await page.waitForTimeout(700);
  const after = await outboundBytes(page);
  expect(after).toBeGreaterThan(before);

  // 3 s of silence plus the 250 ms close confirmation and the 400 ms hangover.
  await expect(indicator).toHaveAttribute("data-state", "Armed", {
    timeout: 15_000,
  });

  // Manual mute is a latch: it stays set through the next tone burst.
  await page.getByTestId("mute-button").click();
  await expect(indicator).toHaveAttribute("data-state", "ManualMuted");
  await expect(page.getByTestId("mute-button")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.waitForTimeout(3_500);
  await expect(indicator).toHaveAttribute("data-state", "ManualMuted");

  await page.getByTestId("mute-button").click();
  await expect(indicator).toHaveAttribute("data-state", "Armed");
  await expect(indicator).toHaveAttribute("data-state", /Open|Hangover/, {
    timeout: 15_000,
  });
});

test("a full room shows the localised capacity error", async ({ page }) => {
  joinMode = "full";
  await openRooms(page);
  await page.getByTestId(`room-${E2E_ROOM_ID}`).click();
  await page.getByTestId("join-button").click();
  await expect(page.getByText("The room is full.")).toBeVisible({
    timeout: 10_000,
  });
});

test("a reconnect restores the call without transmitting during the gap", async ({
  page,
}) => {
  await joinRoom(page);
  const indicator = page.getByTestId("transmit-indicator");
  await expect(indicator).toHaveAttribute("data-state", /Open|Hangover|Armed/, {
    timeout: 15_000,
  });

  await stopLiveKit();
  await expect(page.getByTestId("reconnect-banner")).toBeVisible({
    timeout: 20_000,
  });
  // While suspended the gate is closed; the machine never opens the mic.
  await expect(indicator).not.toHaveAttribute("data-state", "Open");

  await startLiveKit();
  await expect(page.getByTestId("reconnect-banner")).toBeHidden({
    timeout: 60_000,
  });
  await expect(indicator).not.toHaveAttribute("data-state", "Error");
});
