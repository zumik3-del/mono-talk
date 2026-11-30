import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_OPEN_THRESHOLD_DBFS,
} from "../src/transmit/constants";
import {
  DEFAULT_MIC_SENSITIVITY,
  JOIN_MUTED_STORAGE_KEY,
  MAX_MIC_SENSITIVITY,
  MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS,
  MIC_SENSITIVITY_STORAGE_KEY,
  MIN_MIC_SENSITIVITY,
  VAD_HYSTERESIS_DBFS,
  readJoinMuted,
  readMicSensitivity,
  readVadThresholds,
  sensitivityThresholds,
  writeJoinMuted,
  writeMicSensitivity,
} from "../src/settings/deviceSettings";

/**
 * Device settings after #2830: the join-with-mic-muted flag and the five-step
 * VAD sensitivity stored in `localStorage`, plus the level -> threshold map.
 *
 * `localStorage` is faked per test so the fallback branches (missing, corrupt,
 * out-of-range, throwing) are exercised without a browser. Bun has no built-in
 * `localStorage` in the test runner, which also gives the truly-absent case.
 */

const globals = globalThis as unknown as Record<string, unknown>;
const savedLocalStorage = globals.localStorage;

class FakeStorage {
  readonly values = new Map<string, string>();
  throwOnAccess = false;

  getItem(key: string): string | null {
    if (this.throwOnAccess) {
      throw new Error("SecurityError: storage is blocked");
    }
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnAccess) {
      throw new Error("SecurityError: storage is blocked");
    }
    this.values.set(key, value);
  }
}

let storage: FakeStorage;

beforeEach(() => {
  storage = new FakeStorage();
  globals.localStorage = storage;
});

afterAll(() => {
  if (savedLocalStorage === undefined) {
    delete globals.localStorage;
  } else {
    globals.localStorage = savedLocalStorage;
  }
});

describe("mic sensitivity mapping", () => {
  test("level 0 is least sensitive: -30 open, -37 close", () => {
    expect(sensitivityThresholds(0)).toEqual({
      openThresholdDbfs: -30,
      closeThresholdDbfs: -37,
    });
  });

  test("the default level 2 reproduces the fixed production threshold", () => {
    expect(DEFAULT_MIC_SENSITIVITY).toBe(2);
    expect(sensitivityThresholds(DEFAULT_MIC_SENSITIVITY)).toEqual({
      openThresholdDbfs: VAD_OPEN_THRESHOLD_DBFS,
      closeThresholdDbfs: VAD_CLOSE_THRESHOLD_DBFS,
    });
    expect(VAD_OPEN_THRESHOLD_DBFS).toBe(-38);
    expect(VAD_CLOSE_THRESHOLD_DBFS).toBe(-45);
  });

  test("level 4 is most sensitive: -46 open, -53 close", () => {
    expect(sensitivityThresholds(MAX_MIC_SENSITIVITY)).toEqual({
      openThresholdDbfs: -46,
      closeThresholdDbfs: -53,
    });
  });

  test("every step holds the fixed 7 dBFS hysteresis", () => {
    expect(VAD_HYSTERESIS_DBFS).toBe(7);
    for (
      let level = MIN_MIC_SENSITIVITY;
      level <= MAX_MIC_SENSITIVITY;
      level += 1
    ) {
      const { openThresholdDbfs, closeThresholdDbfs } =
        sensitivityThresholds(level);
      expect(openThresholdDbfs - closeThresholdDbfs).toBe(7);
    }
    expect(MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS).toEqual([
      -30, -34, -38, -42, -46,
    ]);
  });

  test("a higher level never produces a higher open threshold", () => {
    let previous = Number.POSITIVE_INFINITY;
    for (
      let level = MIN_MIC_SENSITIVITY;
      level <= MAX_MIC_SENSITIVITY;
      level += 1
    ) {
      const { openThresholdDbfs } = sensitivityThresholds(level);
      expect(openThresholdDbfs).toBeLessThan(previous);
      previous = openThresholdDbfs;
    }
  });

  test("a non-integer level falls back to the default step", () => {
    for (const level of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(sensitivityThresholds(level)).toEqual(
        sensitivityThresholds(DEFAULT_MIC_SENSITIVITY),
      );
    }
  });

  test("an out-of-range level clamps to the nearest end of the slider", () => {
    expect(sensitivityThresholds(-1)).toEqual(sensitivityThresholds(0));
    expect(sensitivityThresholds(99)).toEqual(sensitivityThresholds(4));
  });
});

describe("stored mic sensitivity", () => {
  test("a missing value falls back to the default step", () => {
    expect(readMicSensitivity()).toBe(DEFAULT_MIC_SENSITIVITY);
    expect(storage.values.has(MIC_SENSITIVITY_STORAGE_KEY)).toBe(false);
  });

  test("a corrupt or out-of-range value falls back to the default step", () => {
    for (const stored of [
      "abc",
      "2.5",
      "-1",
      "5",
      "null",
      "NaN",
      "Infinity",
      "-Infinity",
    ]) {
      storage.values.set(MIC_SENSITIVITY_STORAGE_KEY, stored);
      expect(readMicSensitivity()).toBe(DEFAULT_MIC_SENSITIVITY);
    }
  });

  // Fixed in #2832: a blank or whitespace-only stored value is corrupt per the
  // module doc ("a corrupt value falls back to the default step"). `Number("")`
  // and `Number("   ")` are 0, so the reader trims and rejects the blank string
  // before parsing instead of silently reading as the least-sensitive step.
  test("a blank stored value falls back to the default step", () => {
    for (const stored of ["", " ", "   ", "\t\n"]) {
      storage.values.set(MIC_SENSITIVITY_STORAGE_KEY, stored);
      expect(readMicSensitivity()).toBe(DEFAULT_MIC_SENSITIVITY);
    }
  });

  // Padding is not corruption: the level survives surrounding whitespace. The
  // non-default levels (0 and 4) prove trimming happens rather than a fallback
  // to the default step, which is itself 2.
  test("a padded stored value is trimmed and read as its level", () => {
    for (const [stored, level] of [
      [" 2 ", 2],
      ["  0", 0],
      ["4\t", 4],
    ] as const) {
      storage.values.set(MIC_SENSITIVITY_STORAGE_KEY, stored);
      expect(readMicSensitivity()).toBe(level);
    }
  });

  test("every valid level round-trips through storage", () => {
    for (
      let level = MIN_MIC_SENSITIVITY;
      level <= MAX_MIC_SENSITIVITY;
      level += 1
    ) {
      writeMicSensitivity(level);
      expect(storage.values.get(MIC_SENSITIVITY_STORAGE_KEY)).toBe(
        String(level),
      );
      expect(readMicSensitivity()).toBe(level);
    }
  });

  test("writing an out-of-range level clamps what is stored", () => {
    writeMicSensitivity(99);
    expect(storage.values.get(MIC_SENSITIVITY_STORAGE_KEY)).toBe("4");
    expect(readMicSensitivity()).toBe(4);

    writeMicSensitivity(-1);
    expect(storage.values.get(MIC_SENSITIVITY_STORAGE_KEY)).toBe("0");
    expect(readMicSensitivity()).toBe(0);
  });

  test("readVadThresholds follows the stored level", () => {
    expect(readVadThresholds()).toEqual({
      openThresholdDbfs: -38,
      closeThresholdDbfs: -45,
    });

    writeMicSensitivity(4);
    expect(readVadThresholds()).toEqual({
      openThresholdDbfs: -46,
      closeThresholdDbfs: -53,
    });

    writeMicSensitivity(0);
    expect(readVadThresholds()).toEqual({
      openThresholdDbfs: -30,
      closeThresholdDbfs: -37,
    });
  });
});

describe("stored join-muted flag", () => {
  test("a missing flag means join unmuted", () => {
    expect(readJoinMuted()).toBe(false);
  });

  test("only the literal true opts in", () => {
    for (const stored of ["false", "TRUE", "1", "", "yes"]) {
      storage.values.set(JOIN_MUTED_STORAGE_KEY, stored);
      expect(readJoinMuted()).toBe(false);
    }
    storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
    expect(readJoinMuted()).toBe(true);
  });

  test("the flag round-trips through storage", () => {
    writeJoinMuted(true);
    expect(storage.values.get(JOIN_MUTED_STORAGE_KEY)).toBe("true");
    expect(readJoinMuted()).toBe(true);

    writeJoinMuted(false);
    expect(storage.values.get(JOIN_MUTED_STORAGE_KEY)).toBe("false");
    expect(readJoinMuted()).toBe(false);
  });
});

describe("blocked or absent storage", () => {
  test("a throwing localStorage reads as the defaults and writes silently", () => {
    storage.throwOnAccess = true;

    expect(readJoinMuted()).toBe(false);
    expect(readMicSensitivity()).toBe(DEFAULT_MIC_SENSITIVITY);
    expect(readVadThresholds()).toEqual({
      openThresholdDbfs: VAD_OPEN_THRESHOLD_DBFS,
      closeThresholdDbfs: VAD_CLOSE_THRESHOLD_DBFS,
    });
    expect(() => {
      writeJoinMuted(true);
      writeMicSensitivity(4);
    }).not.toThrow();
  });

  test("an absent localStorage reads as the defaults and writes silently", () => {
    delete globals.localStorage;

    expect(readJoinMuted()).toBe(false);
    expect(readMicSensitivity()).toBe(DEFAULT_MIC_SENSITIVITY);
    expect(() => {
      writeJoinMuted(true);
      writeMicSensitivity(4);
    }).not.toThrow();
  });
});
