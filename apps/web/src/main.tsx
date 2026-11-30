import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./index.css";
import { applyTheme } from "./theme/theme";

// Single theme switch point: the shell registers one theme and selects it
// before the first render.
applyTheme();

// The service worker is registered by vite-plugin-pwa (injectRegister: "auto").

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
