/**
 * English message dictionary. It is the source of the MessageKey union, so a
 * new key here is a compile error in every other locale until translated.
 *
 * UI strings live in this folder only - no i18n library.
 */
export const enMessages = {
  appName: "Mono Talk",
  tagline: "Push-to-talk voice for group rides",
  languageLabel: "Language",
  switchTo: "Switch language to {language}",
  pttLabel: "Push to talk",
  pttHint: "Voice is not wired up yet - this is the skeleton build.",
  healthTitle: "API status",
  healthLoading: "Checking the API...",
  healthError: "API is unreachable",
  healthRetry: "Retry",
  healthStatus: "Status",
  healthVersion: "Version",
  healthUptime: "Uptime",
  uptimeSeconds: "{seconds} s",
  uptimeWithMinutes: "{minutes} min {seconds} s",
  footerNote: "Skeleton build: no accounts, rooms or audio yet.",
} as const;

export type MessageKey = keyof typeof enMessages;

/** Every locale must provide exactly the English key set. */
export type Messages = Record<MessageKey, string>;
