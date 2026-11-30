import { describe, expect, test } from "bun:test";
import {
  RECONNECT_MAX_ATTEMPTS,
  reconnectDelay,
} from "../src/livekit/reconnect";

const midpoint = (): number => 0.5;

describe("reconnect backoff", () => {
  test("doubles from 250 ms and caps at 8 s", () => {
    const delays = Array.from({ length: 8 }, (_, attempt) =>
      reconnectDelay(attempt, midpoint),
    );
    expect(delays).toEqual([
      250, 500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
    ]);
  });

  test("jitter stays within ±20 %", () => {
    expect(reconnectDelay(0, () => 0)).toBe(200);
    expect(reconnectDelay(0, () => 1)).toBe(300);
    expect(reconnectDelay(10, () => 0)).toBe(6_400);
    expect(reconnectDelay(10, () => 1)).toBe(9_600);
  });

  test("negative attempts are treated as the first attempt", () => {
    expect(reconnectDelay(-3, midpoint)).toBe(250);
  });

  test("the policy gives up after 12 attempts", () => {
    expect(RECONNECT_MAX_ATTEMPTS).toBe(12);
  });
});
