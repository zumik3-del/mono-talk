import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { APP_LANG, PAGE_SURFACE } from "./src/theme/palette";

/** The web app manifest is a static file, copied to dist untouched. */
const MANIFEST_PATH = fileURLToPath(
  new URL("./public/manifest.webmanifest", import.meta.url),
);

/** Manifest fields that must match the theme tokens instead of drifting. */
const MANIFEST_THEME_FIELDS = [
  "lang",
  "background_color",
  "theme_color",
] as const;

type ManifestField = (typeof MANIFEST_THEME_FIELDS)[number];

/**
 * Fills the `%APP_LANG%` / `%PAGE_SURFACE%` markers in index.html from the
 * shared theme values, so `<html lang>` and the `theme-color` meta tag are
 * derived from the same source, and fails the build when the static web app
 * manifest carries a different `lang` or colour.
 */
function themeHtml(): Plugin {
  return {
    name: "mono-talk-theme-html",
    buildStart() {
      const manifest = JSON.parse(
        readFileSync(MANIFEST_PATH, "utf8"),
      ) as Partial<Record<ManifestField, unknown>>;
      const expected: Record<ManifestField, string> = {
        lang: APP_LANG,
        background_color: PAGE_SURFACE,
        theme_color: PAGE_SURFACE,
      };
      for (const field of MANIFEST_THEME_FIELDS) {
        if (manifest[field] !== expected[field]) {
          this.error(
            `public/manifest.webmanifest "${field}" is ${JSON.stringify(manifest[field])} ` +
              `but src/theme/palette.ts says ${JSON.stringify(expected[field])}`,
          );
        }
      }
    },
    transformIndexHtml(html) {
      return html
        .replaceAll("%APP_LANG%", APP_LANG)
        .replaceAll("%PAGE_SURFACE%", PAGE_SURFACE);
    },
  };
}

/**
 * Dev server proxies /api to the local Elysia API, mirroring the nginx
 * location used in production (which strips the /api prefix).
 *
 * There is deliberately no PWA plugin and no service worker: by product
 * decision the worker goes, because it contradicted the ADR and let an open
 * tab keep serving an old bundle after a deploy. `vite-plugin-pwa` was removed
 * entirely rather than reduced to manifest-only, so `public/manifest.webmanifest`
 * is a plain static file (its theme/lang fields are asserted above) and no
 * workbox runtime or precache manifest is ever generated. Tabs still controlled
 * by a worker from a previous deploy clean themselves up in `src/main.tsx`.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), themeHtml()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
