/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL for API calls; defaults to /api (nginx proxy). */
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
