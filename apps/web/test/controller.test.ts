import { describe, expect, mock, test } from "bun:test";
import {
  CAP_REARM_MS,
  MAX_CONTINUOUS_TRANSMIT_MS,
} from "../src/transmit/constants";
import type { TransmitMachine } from "../src/transmit/machine";

/**
 * The controller imports the AudioWorklet with Vite's `?worker&url` suffix,
 * which Bun cannot resolve. Mock only that specifier; every other module (the
 * machine, the constants) is the real implementation.
 */
const worklet = new URL(
  "../src/transmit/vad-worklet.ts?worker&url",
  import.meta.url,
);
mock.module(
  decodeURIComponent(worklet.pathname) + worklet.search,
  () => ({ default: "mono-talk-vad.worklet.js" }),
);

const { TransmitController } = await import("../src/transmit/controller");

interface ControllerInternals {
  machine: TransmitMachine;
  applyMute(): Promise<void>;
  applyUnmute(): Promise<void>;
}

/** The machine is a plain class; tests drive it directly to avoid a DOM. */
function internals(controller: InstanceType<typeof TransmitController>): ControllerInternals {
  return controller as unknown as ControllerInternals;
}

interface FakeTrack {
  isMuted: boolean;
  readonly calls: string[];
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
}

function fakeTrack(initiallyMuted = true): FakeTrack {
  const calls: string[] = [];
  const track = {
    isMuted: initiallyMuted,
    calls,
    mute: async (): Promise<void> => {
      calls.push("mute");
      track.isMuted = true;
    },
    unmute: async (): Promise<void> => {
      calls.push("unmute");
      track.isMuted = false;
    },
  };
  return track;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe("transmit controller", () => {
  test("the snapshot tracks the latch and the auto-mute flag", () => {
    const controller = new TransmitController();
    const track = fakeTrack();
    controller.attachTrack(track);

    controller.requestMute();
    expect(controller.getSnapshot()).toMatchObject({
      state: "ManualMuted",
      isMuted: true,
      isTransmitting: false,
      isAutoMuted: false,
    });

    controller.requestUnmute();
    expect(controller.getSnapshot()).toMatchObject({
      state: "Armed",
      isMuted: false,
    });
  });

  test("no unmute reaches the track while Suspended", async () => {
    const controller = new TransmitController();
    const track = fakeTrack();
    controller.attachTrack(track);

    controller.notifyDisconnected();
    expect(controller.getSnapshot().state).toBe("Suspended");

    // The machine cannot legally emit an unmute in Suspended; call the private
    // action directly to prove the controller's second guard as well.
    await internals(controller).applyUnmute();

    expect(track.calls).not.toContain("unmute");
    expect(track.isMuted).toBe(true);
    expect(controller.getSnapshot().isTransmitting).toBe(false);
  });

  test("an external track mute is reconciled to a rider latch", async () => {
    const controller = new TransmitController();
    const track = fakeTrack();
    controller.attachTrack(track);

    // Drive the real machine into Open (the worklet normally does this).
    internals(controller).machine.dispatch({ type: "vad:speech", at: 0 });
    await flush();
    expect(internals(controller).machine.state).toBe("Open");
    expect(track.isMuted).toBe(false);

    // An external mutator muted the track; the event reports it.
    track.isMuted = true;
    controller.notifyExternalMute();
    await flush();

    expect(controller.getSnapshot().state).toBe("ManualMuted");
    expect(controller.getSnapshot().isMuted).toBe(true);
    expect(track.isMuted).toBe(true);
    // The track was already muted externally, so no redundant mute is sent.
    expect(track.calls).toEqual(["unmute"]);
  });

  test("the 400 ms timer closes the gate when no worklet frame arrives", async () => {
    const controller = new TransmitController();
    const track = fakeTrack();
    controller.attachTrack(track);
    const machine = internals(controller).machine;

    machine.dispatch({ type: "vad:speech", at: 0 });
    machine.dispatch({ type: "vad:silence", at: 100 });
    expect(machine.state).toBe("Hangover");

    // No vad:tick at all from here on: the fallback timer is the only clock.
    await sleep(250);
    expect(machine.state).toBe("Hangover");

    await sleep(250);
    expect(machine.state).toBe("Armed");
    expect(controller.getSnapshot().state).toBe("Armed");
  });

  test("a speech frame cancels the fallback timer", async () => {
    const controller = new TransmitController();
    controller.attachTrack(fakeTrack());
    const machine = internals(controller).machine;

    machine.dispatch({ type: "vad:speech", at: 0 });
    machine.dispatch({ type: "vad:silence", at: 100 });
    expect(machine.state).toBe("Hangover");

    await sleep(150);
    machine.dispatch({ type: "vad:speech", at: 250 });
    expect(machine.state).toBe("Open");

    // Past the original 400 ms deadline: the timer must not have closed it.
    await sleep(400);
    expect(machine.state).toBe("Open");
  });

  test("the configured close threshold reaches the machine's cap re-arm", () => {
    let now = 0;
    const controller = new TransmitController({
      now: () => now,
      vadOpenThresholdDbfs: -46,
      vadCloseThresholdDbfs: -53,
    });
    controller.attachTrack(fakeTrack());
    const machine = internals(controller).machine;

    machine.dispatch({ type: "vad:speech", at: 0 });
    now = MAX_CONTINUOUS_TRANSMIT_MS;
    machine.dispatch({ type: "vad:tick", rmsDb: -50, at: now });
    expect(machine.state).toBe("Capped");

    // -50 dBFS is above the configured -53 close threshold, so it must not
    // start the 2 s silence window that re-arms the cap.
    now += CAP_REARM_MS;
    machine.dispatch({ type: "vad:tick", rmsDb: -50, at: now });
    expect(machine.state).toBe("Capped");

    // -55 dBFS is below it: 2 s of that re-arms the gate.
    now += 1_000;
    machine.dispatch({ type: "vad:tick", rmsDb: -55, at: now });
    now += CAP_REARM_MS;
    machine.dispatch({ type: "vad:tick", rmsDb: -55, at: now });
    expect(machine.state).toBe("Armed");
  });
});
