/**
 * The single theme switch point.
 *
 * The shell ships one registered theme. `applyTheme` sets `data-theme` on the
 * root element so the token set in `default.css` applies; a second theme is an
 * entry in `THEMES` plus another `[data-theme="..."]` block, never a markup
 * change. There is deliberately no UI, route or setting for this.
 */
export const THEMES = ["default"] as const;

export type ThemeId = (typeof THEMES)[number];

export const DEFAULT_THEME: ThemeId = "default";

/** Applies a registered theme to `<html>`; called once at start-up. */
export function applyTheme(theme: ThemeId = DEFAULT_THEME): void {
  document.documentElement.dataset.theme = theme;
}
