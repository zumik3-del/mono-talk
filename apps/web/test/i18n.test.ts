import { describe, expect, test } from "bun:test";
import { enMessages } from "../src/i18n/messages/en";
import { ruMessages } from "../src/i18n/messages/ru";
import { participantCountKey } from "../src/i18n/plural";
import { errorMessageKey } from "../src/i18n";

describe("i18n parity", () => {
  test("ru has exactly the English key set", () => {
    expect(Object.keys(ruMessages).sort()).toEqual(
      Object.keys(enMessages).sort(),
    );
  });

  test("no message is empty", () => {
    for (const [key, value] of Object.entries(enMessages)) {
      expect(value.trim().length, `en.${key}`).toBeGreaterThan(0);
    }
    for (const [key, value] of Object.entries(ruMessages)) {
      expect(value.trim().length, `ru.${key}`).toBeGreaterThan(0);
    }
  });

  test("the removed callNoParticipants key stays gone", () => {
    // #2828 dropped the local-only hint; the catalogue must not grow it back.
    expect(Object.keys(enMessages)).not.toContain("callNoParticipants");
    expect(Object.keys(ruMessages)).not.toContain("callNoParticipants");
  });

  test("known error codes map to a localised message", () => {
    expect(errorMessageKey("ROOM_FULL")).toBe("errors.ROOM_FULL");
    expect(errorMessageKey("NOT_FOUND")).toBe("errors.NOT_FOUND");
  });

  test("unknown and null error codes fall back to INTERNAL", () => {
    expect(errorMessageKey("SOMETHING_NEW")).toBe("errors.INTERNAL");
    expect(errorMessageKey(null)).toBe("errors.INTERNAL");
  });

  test("participant plurals follow Russian rules", () => {
    expect(participantCountKey("ru", 1)).toBe("participantsOne");
    expect(participantCountKey("ru", 2)).toBe("participantsFew");
    expect(participantCountKey("ru", 4)).toBe("participantsFew");
    expect(participantCountKey("ru", 5)).toBe("participantsMany");
    expect(participantCountKey("ru", 11)).toBe("participantsMany");
    expect(participantCountKey("ru", 21)).toBe("participantsOne");
    expect(participantCountKey("ru", 22)).toBe("participantsFew");
    expect(participantCountKey("ru", 25)).toBe("participantsMany");
  });

  test("English only pluralises one", () => {
    expect(participantCountKey("en", 1)).toBe("participantsOne");
    expect(participantCountKey("en", 2)).toBe("participantsFew");
    expect(participantCountKey("en", 15)).toBe("participantsFew");
  });
});
