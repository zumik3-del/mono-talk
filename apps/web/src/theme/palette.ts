/**
 * Theme values that also have to leave the stylesheet.
 *
 * `<html lang>` and the `theme-color` meta tag are filled from these by the
 * vite theme plugin in `vite.config.ts`. The web app manifest is a static file
 * (`public/manifest.webmanifest`), and the same plugin asserts its `lang` and
 * colours against these values at build start, so it cannot drift from the app
 * shell. Keep `PAGE_SURFACE` in sync with `--surface-page` in
 * `theme/default.css`; everything else stays in the stylesheet.
 */

/** Page surface (slate-950), mirrors `--surface-page`. */
export const PAGE_SURFACE = "#020617";

/** Language of the app shell, used by both `<html lang>` and the manifest. */
export const APP_LANG = "ru";
