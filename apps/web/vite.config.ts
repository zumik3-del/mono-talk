import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";
import { APP_LANG, PAGE_SURFACE } from "./src/theme/palette";

/**
 * Fills the `%APP_LANG%` / `%PAGE_SURFACE%` markers in index.html from the
 * shared theme values, so `<html lang>`, the `theme-color` meta tag and the
 * manifest below are all derived from the same source.
 */
function themeHtml(): Plugin {
  return {
    name: "mono-talk-theme-html",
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
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    themeHtml(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: "auto",
      includeAssets: ["icons/icon-192.png", "icons/icon-512.png"],
      manifest: {
        name: "Mono Talk",
        short_name: "Mono Talk",
        description: "Hands-free voice for group rides",
        lang: APP_LANG,
        start_url: "/",
        scope: "/",
        display: "browser",
        orientation: "portrait",
        background_color: PAGE_SURFACE,
        theme_color: PAGE_SURFACE,
        icons: [
          {
            src: "icons/icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "icons/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "icons/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,png,svg,woff2}"],
        navigateFallback: "/index.html",
      },
    }),
  ],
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
