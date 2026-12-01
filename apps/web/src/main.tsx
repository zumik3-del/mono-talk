import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./index.css";
import { applyTheme } from "./theme/theme";

/** Marks a tab that already retired its service worker once. */
const SW_RETIRED_KEY = "mono-talk:service-worker-retired";

/**
 * Service worker retirement.
 *
 * The app is a plain web page: the service worker went by product decision
 * (see `vite.config.ts`), and the build emits no worker. A tab loaded from an
 * older deploy can still be controlled by that worker and keep serving the old
 * bundle, so on start-up every registration and cache on this origin is
 * dropped; if this document was controlled, it reloads once through the
 * network. Failing cleanup must never break the shell, so it is best effort.
 */
async function retireServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  const wasControlled = navigator.serviceWorker.controller !== null;
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(
    registrations.map((registration) => registration.unregister()),
  );
  if ("caches" in window) {
    const cacheNames = await caches.keys();
    await Promise.all(cacheNames.map((cacheName) => caches.delete(cacheName)));
  }
  if (wasControlled && sessionStorage.getItem(SW_RETIRED_KEY) === null) {
    sessionStorage.setItem(SW_RETIRED_KEY, "1");
    window.location.reload();
  }
}

void retireServiceWorker().catch(() => {
  // A browser that refuses the cleanup still gets the app served.
});

// Single theme switch point: the shell registers one theme and selects it
// before the first render.
applyTheme();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("missing #root element in index.html");
}

createRoot(container).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
