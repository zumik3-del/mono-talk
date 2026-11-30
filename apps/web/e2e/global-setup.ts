import { spawn } from "node:child_process";
import {
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
  audioFixturePath,
  ensureStateDir,
  readState,
  startRtcProxy,
  writeAudioFixture,
  writeState,
} from "./fixtures";

async function isLiveKitUp(): Promise<boolean> {
  try {
    const response = await fetch("http://127.0.0.1:7880");
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Starts a throwaway LiveKit server and writes the fake microphone fixture.
 *
 * Prerequisite: a `livekit-server` binary, either on PATH or via
 * `LIVEKIT_SERVER_BIN`. The repository does not vendor the binary.
 */
export default async function globalSetup(): Promise<void> {
  ensureStateDir();
  writeAudioFixture(audioFixturePath());

  // Clean up a previous run that did not reach teardown.
  try {
    const previous = readState();
    process.kill(previous.pid, "SIGTERM");
    if (previous.proxyPid !== undefined) {
      process.kill(previous.proxyPid, "SIGTERM");
    }
  } catch {
    // No state or already gone.
  }

  if (await isLiveKitUp()) {
    throw new Error(
      "port 7880 is already in use; stop the other LiveKit server before running e2e",
    );
  }

  const bin = process.env.LIVEKIT_SERVER_BIN ?? "livekit-server";
  const args = ["--dev", "--bind", "127.0.0.1"];
  const child = spawn(bin, args, { stdio: "ignore" });

  let exitCode: number | null = null;
  child.once("exit", (code) => {
    exitCode = code;
  });

  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 15_000;
    const poll = async (): Promise<void> => {
      if (exitCode !== null) {
        reject(
          new Error(
            `livekit-server exited with code ${exitCode}; set LIVEKIT_SERVER_BIN to a working binary`,
          ),
        );
        return;
      }
      if (await isLiveKitUp()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(
          new Error(
            "livekit-server did not become ready. Set LIVEKIT_SERVER_BIN to the binary path.",
          ),
        );
        return;
      }
      setTimeout(() => {
        void poll();
      }, 250);
    };
    child.once("error", (error) => {
      reject(
        new Error(
          `could not start livekit-server (${bin}): ${error.message}. Set LIVEKIT_SERVER_BIN.`,
        ),
      );
    });
    void poll();
  });

  if (child.pid === undefined) {
    throw new Error("livekit-server started without a pid");
  }
  // nginx's `location /rtc` equivalent, so the browser URL stays origin-only.
  let proxyPid: number;
  try {
    proxyPid = await startRtcProxy();
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  writeState({ pid: child.pid, bin, args, proxyPid });
  // Keep the dev keys in one place, so the token mint cannot drift.
  process.env.LIVEKIT_API_KEY = LIVEKIT_API_KEY;
  process.env.LIVEKIT_API_SECRET = LIVEKIT_API_SECRET;
}
