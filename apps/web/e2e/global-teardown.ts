import { readState } from "./fixtures";

/** Stops the LiveKit server started by globalSetup. */
export default async function globalTeardown(): Promise<void> {
  try {
    const state = readState();
    process.kill(state.pid, "SIGKILL");
  } catch {
    // Already stopped (the reconnect test may have replaced it).
  }
}
