import { describe, expect, test } from "bun:test";
import { ROOM_NAME_MAX_LENGTH, ROOM_NAME_MIN_LENGTH } from "@mono-talk/shared";
import { enMessages } from "../src/i18n/messages/en";
import { ruMessages } from "../src/i18n/messages/ru";
import { pickNameIdea } from "../src/rooms/nameIdea";

function ideas(raw: string): string[] {
  return raw
    .split("|")
    .map((idea) => idea.trim())
    .filter((idea) => idea.length > 0);
}

describe("room name ideas", () => {
  for (const [locale, messages] of [
    ["en", enMessages],
    ["ru", ruMessages],
  ] as const) {
    test(`${locale} offers a usable pool`, () => {
      const pool = ideas(messages.roomNameIdeas);
      expect(pool.length).toBeGreaterThanOrEqual(12);
      expect(new Set(pool).size).toBe(pool.length);
    });

    test(`${locale} ideas fit the shared room name bounds`, () => {
      for (const idea of ideas(messages.roomNameIdeas)) {
        expect(idea.length, idea).toBeGreaterThanOrEqual(ROOM_NAME_MIN_LENGTH);
        expect(idea.length, idea).toBeLessThanOrEqual(ROOM_NAME_MAX_LENGTH);
      }
    });
  }

  test("the first draw takes the first idea", () => {
    expect(pickNameIdea("Alpha|Bravo|Charlie", () => 0)).toBe("Alpha");
  });

  test("the last draw takes the last idea", () => {
    expect(pickNameIdea("Alpha|Bravo|Charlie", () => 0.999999)).toBe("Charlie");
  });

  test("draws outside [0, 1) are clamped to the pool", () => {
    expect(pickNameIdea("Alpha|Bravo|Charlie", () => 1)).toBe("Charlie");
    expect(pickNameIdea("Alpha|Bravo|Charlie", () => -3)).toBe("Alpha");
  });

  test("the draw lands on the mid idea for a mid value", () => {
    expect(pickNameIdea("Alpha|Bravo|Charlie", () => 0.5)).toBe("Bravo");
  });

  test("separator whitespace is trimmed away", () => {
    expect(pickNameIdea("  Alpha | Bravo  ", () => 0.7)).toBe("Bravo");
  });

  test("an empty pool yields nothing to submit", () => {
    expect(pickNameIdea("")).toBe("");
    expect(pickNameIdea(" | | ")).toBe("");
  });
});
