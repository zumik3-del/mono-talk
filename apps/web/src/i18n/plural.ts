import type { Locale } from ".";
import type { MessageKey } from "./messages/en";

/**
 * Plural selection for participant counts (design §8.9). v0.1 pluralises
 * nothing else, so this tiny helper replaces an ICU dependency.
 */
export function participantCountKey(
  locale: Locale,
  count: number,
): MessageKey {
  if (locale === "ru") {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) {
      return "participantsOne";
    }
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      return "participantsFew";
    }
    return "participantsMany";
  }
  return count === 1 ? "participantsOne" : "participantsFew";
}
