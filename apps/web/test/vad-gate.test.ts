import { describe, expect, test } from "bun:test";
import {
  VAD_CLOSE_CONFIRM_MS,
  VAD_OPEN_CONFIRM_MS,
} from "../src/transmit/constants";
import {
  EnergyGate,
  meanSquareToDbfs,
  rmsToDbfs,
} from "../src/transmit/gate";

/** Feeds one window and returns the gate result. */
function frame(gate: EnergyGate, rmsDb: number, index: number) {
  return gate.push(rmsDb, index * 20);
}

describe("energy gate", () => {
  test("stays closed below the open threshold", () => {
    const gate = new EnergyGate();
    for (let index = 0; index < 10; index += 1) {
      const result = frame(gate, -39, index);
      expect(result.speech).toBe(false);
      expect(result.speaking).toBe(false);
    }
  });

  test("opens after the 40 ms confirmation, not before", () => {
    const gate = new EnergyGate();
    expect(frame(gate, -20, 0).speech).toBe(false);
    expect(frame(gate, -20, 1).speech).toBe(false);
    const confirmed = frame(gate, -20, 2);
    expect(confirmed.speech).toBe(true);
    expect(confirmed.speaking).toBe(true);
  });

  test("a gap below the open threshold resets the confirmation", () => {
    const gate = new EnergyGate();
    expect(frame(gate, -20, 0).speech).toBe(false);
    expect(frame(gate, -50, 1).speech).toBe(false);
    expect(frame(gate, -20, 2).speech).toBe(false);
    expect(frame(gate, -20, 3).speech).toBe(false);
    expect(frame(gate, -20, 4).speech).toBe(true);
  });

  test("hysteresis keeps a speaking gate open between thresholds", () => {
    const gate = new EnergyGate();
    frame(gate, -20, 0);
    frame(gate, -20, 1);
    expect(frame(gate, -20, 2).speaking).toBe(true);
    // -40 dBFS is above the close threshold but below the open threshold.
    for (let index = 3; index < 20; index += 1) {
      const result = frame(gate, -40, index);
      expect(result.silence).toBe(false);
      expect(result.speaking).toBe(true);
    }
  });

  test("closes after 250 ms below the close threshold", () => {
    const gate = new EnergyGate();
    frame(gate, -20, 0);
    frame(gate, -20, 1);
    frame(gate, -20, 2);
    let closed = false;
    for (let index = 3; index < 20; index += 1) {
      const result = frame(gate, -60, index);
      if (result.silence) {
        closed = true;
        // 250 ms after the first sub-threshold window (index 3 -> 60 ms).
        expect(index * 20 - 60).toBeGreaterThanOrEqual(250);
        break;
      }
    }
    expect(closed).toBe(true);
  });

  test("reopens after closing", () => {
    const gate = new EnergyGate();
    frame(gate, -20, 0);
    frame(gate, -20, 1);
    frame(gate, -20, 2);
    for (let index = 3; index < 20; index += 1) {
      if (frame(gate, -60, index).silence) {
        break;
      }
    }
    frame(gate, -20, 20);
    frame(gate, -20, 21);
    expect(frame(gate, -20, 22).speech).toBe(true);
  });

  test("reset drops in-flight confirmations", () => {
    const gate = new EnergyGate();
    frame(gate, -20, 0);
    frame(gate, -20, 1);
    frame(gate, -20, 2);
    expect(gate.isSpeaking).toBe(true);
    gate.reset();
    expect(gate.isSpeaking).toBe(false);
    expect(frame(gate, -20, 2).speech).toBe(false);
  });

  test("thresholds are configurable", () => {
    const gate = new EnergyGate({
      openThresholdDbfs: -20,
      closeThresholdDbfs: -30,
    });
    expect(frame(gate, -25, 0).speech).toBe(false);
    expect(frame(gate, -19, 1).speech).toBe(false);
    expect(frame(gate, -19, 2).speech).toBe(false);
    expect(frame(gate, -19, 3).speech).toBe(true);
  });
});

describe("dBFS helpers", () => {
  test("digital silence maps to negative infinity", () => {
    expect(rmsToDbfs(0)).toBe(Number.NEGATIVE_INFINITY);
    expect(meanSquareToDbfs(0)).toBe(Number.NEGATIVE_INFINITY);
  });

  test("full scale is 0 dBFS", () => {
    expect(rmsToDbfs(1)).toBeCloseTo(0, 6);
    expect(meanSquareToDbfs(1)).toBeCloseTo(0, 6);
  });

  test("half scale is about -6 dBFS", () => {
    expect(rmsToDbfs(0.5)).toBeCloseTo(-6.02, 2);
  });
});

describe("audio-clock timing with dropped frames", () => {
  /**
   * The worklet posts one message per analysis window, but the main thread can
   * miss messages (hidden tab, GC, a busy render). The gate is deliberately
   * timestamp-driven, so a dropped window must not delay a confirmation.
   */
  function openedGate(): EnergyGate {
    const gate = new EnergyGate();
    expect(gate.push(-20, 0).speech).toBe(false);
    expect(gate.push(-20, VAD_OPEN_CONFIRM_MS).speech).toBe(true);
    return gate;
  }

  test("a dropped frame does not postpone the close confirmation", () => {
    const gate = openedGate();
    expect(gate.push(-60, 100).silence).toBe(false);

    // No frame between 100 ms and 400 ms: the audio clock still proves 300 ms
    // below the close threshold, so the very next frame must close.
    const result = gate.push(-60, 400);
    expect(result.silence).toBe(true);
    expect(result.speaking).toBe(false);
  });

  test("the close confirmation is exact at 250 ms", () => {
    const gate = openedGate();
    expect(gate.push(-60, 100).silence).toBe(false);
    expect(
      gate.push(-60, 100 + VAD_CLOSE_CONFIRM_MS - 1).silence,
    ).toBe(false);
    expect(gate.push(-60, 100 + VAD_CLOSE_CONFIRM_MS).silence).toBe(true);
  });

  test("the open confirmation is exact at 40 ms with dropped frames", () => {
    const gate = new EnergyGate();
    expect(gate.push(-20, 100).speech).toBe(false);
    expect(
      gate.push(-20, 100 + VAD_OPEN_CONFIRM_MS - 1).speech,
    ).toBe(false);
    expect(gate.push(-20, 100 + VAD_OPEN_CONFIRM_MS).speech).toBe(true);
  });

  test("a loud frame between silent gaps restarts the close confirmation", () => {
    const gate = openedGate();
    expect(gate.push(-60, 100).silence).toBe(false);
    // -40 dBFS is below the open threshold but above the close threshold.
    expect(gate.push(-40, 300).silence).toBe(false);
    expect(gate.push(-60, 549).silence).toBe(false);

    const startedAt = 549;
    expect(
      gate.push(-60, startedAt + VAD_CLOSE_CONFIRM_MS - 1).silence,
    ).toBe(false);
    expect(gate.push(-60, startedAt + VAD_CLOSE_CONFIRM_MS).silence).toBe(
      true,
    );
  });
});
