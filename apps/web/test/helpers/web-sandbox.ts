import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A throwaway copy of `apps/web` that vite tooling can treat as its own
 * project.
 *
 * `vite.config.ts` resolves `public/manifest.webmanifest` relative to itself,
 * so a build (or a config import) pointed at the copy reads and drifts the
 * copy's manifest, never the tracked one. Several tests read the tracked
 * manifest; writing it in place raced with them and could leave the checkout
 * drifted when a build started between a drift write and its restore.
 *
 * The copy mirrors the repo layout (`<sandbox>/apps/web`) so the inherited
 * `../../tsconfig.base.json` still resolves, and stages the flat `node_modules`
 * by symlink so dependency resolution is the one the real project uses.
 */

/** The real `apps/web`, which a sandbox is copied from and never written. */
export const REAL_WEB_ROOT = join(import.meta.dir, "..", "..");

/** Files a vite build reads by path; copied so the sandbox is self-contained. */
const COPIED_FILES = [
  "vite.config.ts",
  "index.html",
  "tsconfig.json",
  "package.json",
] as const;

/** Directories a vite build reads; `public/` holds the manifest and icons. */
const COPIED_DIRS = ["src", "public"] as const;

export interface WebSandbox {
  /** The sandboxed `apps/web` root, used as the project directory of a build. */
  readonly webRoot: string;
  /** The sandboxed `public/manifest.webmanifest`. */
  readonly manifestPath: string;
  /** Deletes the sandbox and everything in it. */
  remove(): void;
}

/** Copies the web app into a fresh temp directory; the caller must `remove()`. */
export function createWebSandbox(): WebSandbox {
  const sandboxRepo = mkdtempSync(join(tmpdir(), "mono-talk-web-sandbox-"));
  const webRoot = join(sandboxRepo, "apps", "web");
  try {
    mkdirSync(webRoot, { recursive: true });
    cpSync(
      join(REAL_WEB_ROOT, "..", "..", "tsconfig.base.json"),
      join(sandboxRepo, "tsconfig.base.json"),
    );
    for (const file of COPIED_FILES) {
      cpSync(join(REAL_WEB_ROOT, file), join(webRoot, file));
    }
    for (const dir of COPIED_DIRS) {
      cpSync(join(REAL_WEB_ROOT, dir), join(webRoot, dir), { recursive: true });
    }
    symlinkSync(join(REAL_WEB_ROOT, "node_modules"), join(webRoot, "node_modules"), "dir");
  } catch (error) {
    rmSync(sandboxRepo, { recursive: true, force: true });
    throw error;
  }

  return {
    webRoot,
    manifestPath: join(webRoot, "public", "manifest.webmanifest"),
    remove(): void {
      rmSync(sandboxRepo, { recursive: true, force: true });
    },
  };
}
