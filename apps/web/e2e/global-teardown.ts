import { readState, stopRtcProxy } from "./fixtures";

/** Stops the LiveKit server and the `/rtc` proxy started by globalSetup. */
export default async function globalTeardown(): Promise<void> {
  try {
    const state = readState();
    try {
      process.kill(state.pid, "SIGKILL");
    } catch {
      // Already stopped (the reconnect test may have replaced it).
    }
    if (state.proxyPid !== undefined) {
      await stopRtcProxy(state.proxyPid);
    }
  } catch {
    // No state file (globalSetup failed before writing it).
  }
}
