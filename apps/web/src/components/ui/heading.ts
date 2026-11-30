/**
 * Type scale for headings, shared by every screen.
 *
 * Three levels, one class string each: the page title a screen owns, the title
 * of a section or card inside it, and an eyebrow that labels a short block.
 * Screens import these instead of restating sizes, so equivalent headings
 * cannot drift apart again (UI audit #2840, heading-scale finding).
 */
export const PAGE_TITLE = "text-2xl font-semibold tracking-tight text-primary";

export const SECTION_TITLE = "text-lg font-semibold text-primary";

export const EYEBROW =
  "text-xs font-semibold uppercase tracking-wide text-muted";
