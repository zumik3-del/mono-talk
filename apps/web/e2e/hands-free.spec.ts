import { expect, test, type Page } from "@playwright/test";
import { installApiRoutes, joinUrls, type JoinMode } from "./api-routes";
import {
  E2E_RTC_PROXY_PORT,
  E2E_ROOM_ID,
  E2E_ROOM_NAME,
  startLiveKit,
  stopLiveKit,
} from "./fixtures";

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

/**
 * Outbound audio at 24 kbps is ~2100 bytes per 700 ms window. Anything at or
 * below PLATEAU_BYTES is a plateau (the muted track is disabled, so it sends no
 * media); at least OPEN_MIN_BYTES must flow when a tone is being transmitted.
 */
const PLATEAU_BYTES = 200;
const OPEN_MIN_BYTES = 1_000;
const SAMPLE_WINDOW_MS = 700;

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  joinMode = "ok";
  joinUrls.length = 0;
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

/** Card text: the room name followed by the right-aligned active/max count. */
const ROOM_CARD_TEXT = new RegExp(`^${E2E_ROOM_NAME}\\s*0/15$`);

/**
 * The adopted room list (#2851): one page title (H1 "Rooms" in the header) and
 * the create-room card's H2. The older header rendered H1 "Mono Talk" with an
 * H2 "Rooms", so a level-2 "Rooms" wait now hangs on the very first screen.
 */
async function openRooms(page: Page): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Rooms", level: 1 }),
  ).toBeVisible();
  // Exactly one page title; the create-room block is the section title below.
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(
    page.getByRole("heading", { name: "Create a room", level: 2 }),
  ).toBeVisible();

  // The create-room input is a hidden-label FormField: the sr-only label gives
  // it the accessible name, and there is no aria-label or visible caption.
  const nameField = page.getByLabel("Room name", { exact: true });
  await expect(nameField).toBeVisible();
  await expect(nameField).toHaveAttribute("placeholder", "Sunday ride");
  const label = page.locator("label", { hasText: "Room name" });
  await expect(label).toHaveCount(1);
  await expect(label).toHaveClass(/\bsr-only\b/);

  const randomControl = page.getByRole("button", {
    name: "Random room name",
  });
  await expect(randomControl).toBeVisible();
  const pathnameBeforeClick = new URL(page.url()).pathname;
  await randomControl.click();
  const generated = await nameField.inputValue();
  const maxLength = Number(await nameField.getAttribute("maxlength"));
  expect(maxLength).toBeGreaterThan(0);
  expect(generated.length).toBeGreaterThan(0);
  expect(generated.length).toBeLessThanOrEqual(maxLength);
  expect(new URL(page.url()).pathname).toBe(pathnameBeforeClick);
  await expect(
    page.getByRole("heading", { name: "Rooms", level: 1 }),
  ).toBeVisible();
  await expect(page.getByTestId("leave-button")).toHaveCount(0);
  await nameField.fill("");

  // The room card is the only join affordance: name + active/max, plus a
  // decorative chevron that must not add text or an accessible name.
  const card = page.getByTestId(`room-${E2E_ROOM_ID}`);
  await expect(card).toBeVisible();
  await expect(card).toHaveText(ROOM_CARD_TEXT);
  await expect(page.getByTestId(`room-${E2E_ROOM_ID}-active`)).toHaveText(
    "0/15",
  );
  const chevron = card.locator("svg");
  await expect(chevron).toHaveCount(1);
  await expect(chevron).toHaveAttribute("aria-hidden", "true");
}

async function joinRoom(page: Page): Promise<void> {
  await openRooms(page);
  // The card tap is the join gesture (#2825): there is no prejoin step and no
  // join button any more.
  await page.getByTestId(`room-${E2E_ROOM_ID}`).click();
  // The header name comes from the join response, so this waits for the join.
  await expect(
    page.getByRole("heading", { name: E2E_ROOM_NAME, level: 2 }),
  ).toBeVisible({ timeout: 20_000 });
  // The transient joining card is gone: the tap landed on the in-call surface,
  // whose header is the compact AppHeader (app-name H1) above that H2.
  await expect(page.getByTestId("call-joining")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Mono Talk", level: 1 }),
  ).toBeVisible();
  await expect(page.getByTestId("leave-button")).toBeVisible();
  // `Listening`/`Talking` is only reached once the muted track is published.
  await expect(page.getByTestId("transmit-indicator")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("transmit-indicator")).toHaveText(
    /Listening|Talking/,
    { timeout: 20_000 },
  );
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
  const muteButton = page.getByTestId("mute-button");

  // Wait for the tone onset itself (not Hangover) so the sample window is
  // entirely inside the tone; `Open` is entered on the first 40 ms of speech.
  await expect(indicator).toHaveAttribute("data-state", "Open", {
    timeout: 15_000,
  });

  const before = await outboundBytes(page);
  await page.waitForTimeout(SAMPLE_WINDOW_MS);
  const after = await outboundBytes(page);
  expect(
    after - before,
    `outbound audio grew only ${after - before} bytes in ${SAMPLE_WINDOW_MS} ms while the gate was Open; the published track is not actually unmuted (or no audio is flowing)`,
  ).toBeGreaterThan(OPEN_MIN_BYTES);

  // 3 s of silence plus the 250 ms close confirmation and the 400 ms hangover.
  await expect(indicator).toHaveAttribute("data-state", "Armed", {
    timeout: 15_000,
  });

  // Design §12.2: once the silence window has closed the gate, the wire must
  // plateau, not merely the UI label. DTX also suppresses an unmuted track
  // during true silence, so this window alone cannot prove a track-level mute;
  // the mid-tone check below is the strong one.
  const closedBefore = await outboundBytes(page);
  const closedStateBefore = await indicator.getAttribute("data-state");
  await page.waitForTimeout(300);
  const closedAfter = await outboundBytes(page);
  const closedStateAfter = await indicator.getAttribute("data-state");
  // A new tone legitimately reopens the gate; only a window that stays Armed
  // is evidence about mute behaviour.
  if (closedStateBefore === "Armed" && closedStateAfter === "Armed") {
    expect(
      closedAfter - closedBefore,
      `outbound audio grew ${closedAfter - closedBefore} bytes in 300 ms after the gate closed while the indicator stayed Armed; the published track is not actually muted`,
    ).toBeLessThanOrEqual(PLATEAU_BYTES);
  }

  // Wait for a fresh tone, then mute while it is definitely playing: this is
  // the window where a track-level mute bug becomes measurable.
  await expect(indicator).toHaveAttribute("data-state", "Open", {
    timeout: 15_000,
  });
  await muteButton.click();
  await expect(indicator).toHaveAttribute("data-state", "ManualMuted");
  await expect(muteButton).toHaveAttribute("aria-pressed", "true");

  // The mute control is synchronous in the machine, but the WebRTC sender can
  // still flush ~200 ms of already-encoded audio. Let that drain first; a hot
  // mic keeps growing for the whole sample window, not just this settle.
  await page.waitForTimeout(400);
  const mutedBefore = await outboundBytes(page);
  await page.waitForTimeout(SAMPLE_WINDOW_MS);
  const mutedAfter = await outboundBytes(page);
  expect(
    mutedAfter - mutedBefore,
    `outbound audio grew ${mutedAfter - mutedBefore} bytes in ${SAMPLE_WINDOW_MS} ms of a loud tone while manually muted; the latch did not reach the track`,
  ).toBeLessThanOrEqual(PLATEAU_BYTES);

  // The latch must survive the rest of this tone and the next one.
  await page.waitForTimeout(6_000);
  await expect(indicator).toHaveAttribute("data-state", "ManualMuted");

  await muteButton.click();
  await expect(indicator).toHaveAttribute("data-state", "Armed");
  await expect(indicator).toHaveAttribute("data-state", /Open|Hangover/, {
    timeout: 15_000,
  });
});

test("tapping the room card joins directly, with the room name from the join response", async ({
  page,
}) => {
  await openRooms(page);
  // The list card carries the room name and the right-aligned active/max
  // occupancy (openRooms asserts the full card text and its chevron).
  await expect(page.getByTestId(`room-${E2E_ROOM_ID}`)).toContainText(
    E2E_ROOM_NAME,
  );

  await page.getByTestId(`room-${E2E_ROOM_ID}`).click();

  // No intermediate prejoin screen: the in-call UI is the first thing shown.
  await expect(
    page.getByRole("heading", { name: E2E_ROOM_NAME, level: 2 }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("call-joining")).toHaveCount(0);
  await expect(page.getByTestId("transmit-indicator")).toBeVisible();
  await expect(page.getByTestId("leave-button")).toBeVisible();

  // Leaving ends the call and returns to the room list, not to a dead screen.
  await page.getByTestId("leave-button").click();
  await expect(
    page.getByRole("heading", { name: "Rooms", level: 1 }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId(`room-${E2E_ROOM_ID}`)).toBeVisible();
});

test("a full room shows the localised capacity error", async ({ page }) => {
  joinMode = "full";
  await openRooms(page);
  await page.getByTestId(`room-${E2E_ROOM_ID}`).click();
  // The failed join renders the error result, not the in-call surface.
  await expect(
    page.getByRole("heading", { name: "The room is full.", level: 3 }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("transmit-indicator")).toHaveCount(0);
  await expect(page.getByTestId("leave-button")).toHaveCount(0);
  // The failure still offers the way back to the list.
  await expect(
    page.getByRole("button", { name: "Back to rooms" }),
  ).toBeVisible();
});

test("the join URL is the websocket origin and the SDK appends /rtc once", async ({
  page,
}) => {
  const socketPaths: string[] = [];
  page.on("websocket", (socket) => {
    const url = new URL(socket.url());
    if (url.port === String(E2E_RTC_PROXY_PORT)) {
      socketPaths.push(url.pathname);
    }
  });

  await joinRoom(page);

  // The browser must consume the origin-only URL from the join response; the
  // SDK then appends /rtc (or /rtc/v1) itself.
  const lastJoinUrl = joinUrls.at(-1);
  expect(lastJoinUrl).toBeDefined();
  if (lastJoinUrl === undefined) {
    throw new Error("the join response did not carry a URL");
  }
  const joinUrl = new URL(lastJoinUrl);
  expect(joinUrl.pathname).toBe("/");
  expect(joinUrl.search).toBe("");
  expect(joinUrl.hash).toBe("");

  // The socket reached the nginx-like proxy on its /rtc path, never a doubled
  // /rtc/rtc (which is the production bug: a path in the handed-out URL).
  expect(socketPaths.length).toBeGreaterThan(0);
  for (const path of socketPaths) {
    expect(path).not.toMatch(/^\/rtc\/rtc/);
    expect(path === "/rtc" || path === "/rtc/v1").toBe(true);
  }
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
  // While suspended the gate is frozen: the machine state itself must be
  // Suspended, not merely "not Open".
  await expect(indicator).toHaveAttribute("data-state", "Suspended");

  await startLiveKit();
  await expect(page.getByTestId("reconnect-banner")).toBeHidden({
    timeout: 60_000,
  });
  // Recovery must not land in Error (or stay suspended).
  await expect(indicator).not.toHaveAttribute("data-state", /Error|Suspended/);
});
