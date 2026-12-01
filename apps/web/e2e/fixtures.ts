import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared e2e harness state.
 *
 * The harness runs the real Vite app and a real LiveKit server, and stubs only
 * the HTTP API (including the token mint) at the Playwright routing layer.
 * That keeps the auth flow and the app's HTTP client untouched while still
 * exercising the actual WebRTC path with Chromium's fake audio device. The
 * join response points at a small `/rtc` proxy (rtc-proxy.mjs) that stands in
 * for nginx, so the browser connects with the production origin-only URL.
 */

export const E2E_ROOM_ID = "e2e-room";
export const E2E_ROOM_NAME = "E2E test room";
export const E2E_IDENTITY = "u-e2e";
export const LIVEKIT_API_KEY = "devkey";
export const LIVEKIT_API_SECRET = "secret";
/**
 * Port of the harness `/rtc` proxy (see rtc-proxy.mjs). The join response
 * hands the browser only this origin, exactly like production, so the SDK
 * appends `/rtc` itself and the proxy preserves the path to LiveKit.
 */
export const E2E_RTC_PROXY_PORT = 7888;
export const E2E_LIVEKIT_URL = `ws://127.0.0.1:${E2E_RTC_PROXY_PORT}`;

export interface HarnessState {
  readonly pid: number;
  readonly bin: string;
  readonly args: readonly string[];
  /** pid of the `/rtc` proxy child, when one was started. */
  readonly proxyPid?: number;
}

export function stateDir(): string {
  return process.env.E2E_STATE_DIR ?? join(tmpdir(), "mono-talk-e2e");
}

export function stateFile(): string {
  return join(stateDir(), "livekit.json");
}

export function audioFixturePath(): string {
  return join(stateDir(), "speech-silence.wav");
}

export function ensureStateDir(): void {
  mkdirSync(stateDir(), { recursive: true });
}

export function readState(): HarnessState {
  return JSON.parse(readFileSync(stateFile(), "utf8")) as HarnessState;
}

export function writeState(state: HarnessState): void {
  ensureStateDir();
  writeFileSync(stateFile(), JSON.stringify(state));
}

/**
 * 6 s of fake microphone audio: 3 s of a 1 kHz tone (well above the open
 * threshold) followed by 3 s of digital silence (below the close threshold).
 * 48 kHz mono / 16-bit PCM.
 */
export function writeAudioFixture(path: string): void {
  ensureStateDir();
  if (existsSync(path)) {
    return;
  }
  const sampleRate = 48_000;
  const durationSeconds = 6;
  const toneSeconds = 3;
  const samples = sampleRate * durationSeconds;
  const data = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const seconds = index / sampleRate;
    const value =
      seconds < toneSeconds
        ? 0.5 * Math.sin(2 * Math.PI * 1_000 * seconds)
        : 0;
    data.writeInt16LE(Math.round(value * 32_767), index * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/** Mints a LiveKit token with the dev keys the e2e server runs with. */
export function mintLiveKitToken(identity: string, name: string): string {
  const now = Math.floor(Date.now() / 1_000);
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: LIVEKIT_API_KEY,
      sub: identity,
      name,
      nbf: now - 10,
      exp: now + 6 * 60 * 60,
      video: {
        room: E2E_ROOM_ID,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        // The client publishes the manual-mute intent as a participant
        // attribute; without this grant the e2e server rejects the update and
        // the riders list silently falls back to "never pressed Mute" (#2870).
        canUpdateOwnMetadata: true,
        canPublishData: false,
      },
    }),
  );
  const signature = createHmac("sha256", LIVEKIT_API_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

async function isLiveKitUp(): Promise<boolean> {
  try {
    const response = await fetch("http://127.0.0.1:7880");
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForLiveKit(up: boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await isLiveKitUp()) === up) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  throw new Error(`livekit-server did not become ${up ? "ready" : "stopped"}`);
}

function rtcProxyScriptPath(): string {
  return fileURLToPath(new URL("./rtc-proxy.mjs", import.meta.url));
}

async function isPortOpen(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

async function waitForPort(port: number, open: boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await isPortOpen(port)) === open) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  throw new Error(`port ${port} did not become ${open ? "ready" : "closed"}`);
}

/**
 * Starts the `/rtc` proxy that stands in for nginx (see rtc-proxy.mjs) and
 * returns its pid.
 */
export async function startRtcProxy(): Promise<number> {
  if (await isPortOpen(E2E_RTC_PROXY_PORT)) {
    throw new Error(
      `port ${E2E_RTC_PROXY_PORT} is already in use; stop the other rtc proxy before running e2e`,
    );
  }
  const child = spawn(process.execPath, [rtcProxyScriptPath()], {
    stdio: "ignore",
    env: {
      ...process.env,
      E2E_RTC_PROXY_PORT: String(E2E_RTC_PROXY_PORT),
    },
  });
  if (child.pid === undefined) {
    throw new Error("rtc proxy started without a pid");
  }
  await waitForPort(E2E_RTC_PROXY_PORT, true);
  return child.pid;
}

/** Stops the harness `/rtc` proxy and waits for its port to close. */
export async function stopRtcProxy(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  await waitForPort(E2E_RTC_PROXY_PORT, false);
}

/** Stops the harness LiveKit server (used by the reconnect test). */
export async function stopLiveKit(): Promise<void> {
  try {
    // SIGKILL models an abrupt link loss; SIGTERM drains for departure_timeout
    // and would keep the port open for ~20 s.
    process.kill(readState().pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  await waitForLiveKit(false);
}

/** Restarts the harness LiveKit server and records its new pid. */
export async function startLiveKit(): Promise<void> {
  const state = readState();
  const child = spawn(state.bin, [...state.args], { stdio: "ignore" });
  if (child.pid === undefined) {
    throw new Error("livekit-server restarted without a pid");
  }
  writeState({ ...state, pid: child.pid });
  await waitForLiveKit(true);
}
