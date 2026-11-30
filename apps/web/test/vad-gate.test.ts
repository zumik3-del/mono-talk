import { describe, expect, test } from "bun:test";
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
