/**
 * Theme values that also have to leave the stylesheet.
 *
 * The PWA manifest and the `theme-color` meta tag are generated from these in
 * `vite.config.ts` (the html markers are filled in there), so they cannot drift
 * from the app shell. Keep `PAGE_SURFACE` in sync with `--surface-page` in
 * `theme/default.css`; everything else stays in the stylesheet.
 */

/** Page surface (slate-950), mirrors `--surface-page`. */
export const PAGE_SURFACE = "#020617";

/** Language of the app shell, used by both `<html lang>` and the manifest. */
export const APP_LANG = "ru";
