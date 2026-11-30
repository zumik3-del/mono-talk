import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfig, type Plugin, type ResolvedConfig } from "vite";
import { APP_LANG, PAGE_SURFACE } from "../src/theme/palette";
import { createWebSandbox } from "./helpers/web-sandbox";

/**
 * Theme metadata after #2847: there is no service worker and no PWA plugin, so
 * the web app manifest ships as the static `public/manifest.webmanifest` and
 * the vite theme plugin only fills the html markers (`<html lang>` and the
 * `theme-color` meta tag) plus a build-start drift guard on that static file.
 *
 * The pre-fix revision shipped a literal `#0f172a` (slate-900) in both the meta
 * tag and the manifest while the page surface was slate-950, and the manifest
 * repeated the language by hand.
 *
 * The assertions drive the real vite config: its `transformIndexHtml` hook
 * produces the built index.html and its `buildStart` hook is the guard that the
 * real build runs, exercised here with a recording plugin context. The drift
 * case imports a config from a sandboxed copy of the web app, so it can write a
 * drifted manifest without touching the tracked one. Mocking `node:fs` here
 * instead was a process-wide substitution that outlived the test and poisoned
 * every file imported after it (`bun test` shares one process), which made the
 * manifest assertions of `pwa-build` read a drifted file that does not exist.
 */

const WEB_ROOT = join(import.meta.dir, "..");
const MANIFEST_PATH = join(WEB_ROOT, "public", "manifest.webmanifest");

/** Plugin context the theme plugin uses: `error` fails the build. */
interface GuardContext {
  error(message: string): void;
}

/** The hooks of `mono-talk-theme-html`, structurally as the config declares them. */
interface ThemePlugin {
  name: string;
  buildStart?: (this: GuardContext) => void;
  transformIndexHtml?:
    | ((html: string) => string)
    | { handler: (html: string) => string };
}

let config: ResolvedConfig;
let themePlugin: ThemePlugin;
let template: string;
let builtHtml: string;
let manifestSource: string;
let manifest: Record<string, unknown>;

const THEME_PLUGIN = "mono-talk-theme-html";

function findThemePlugin(plugins: ReadonlyArray<Plugin | unknown>): ThemePlugin {
  const plugin = plugins.find(
    (candidate) => (candidate as { name?: string } | undefined)?.name === THEME_PLUGIN,
  );
  if (plugin === undefined) {
    throw new Error(`vite config registers no ${THEME_PLUGIN} plugin`);
  }
  return plugin as unknown as ThemePlugin;
}

/** Runs the build-start guard and returns the messages it failed the build with. */
function runGuard(plugin: ThemePlugin): string[] {
  const errors: string[] = [];
  plugin.buildStart?.call({
    error(message: string) {
      errors.push(message);
    },
  });
  return errors;
}

beforeAll(async () => {
  config = await resolveConfig(
    {
      root: WEB_ROOT,
      configFile: join(WEB_ROOT, "vite.config.ts"),
      logLevel: "silent",
      mode: "production",
    },
    "build",
  );

  template = readFileSync(join(WEB_ROOT, "index.html"), "utf8");
  manifestSource = readFileSync(MANIFEST_PATH, "utf8");
  manifest = JSON.parse(manifestSource) as Record<string, unknown>;

  themePlugin = findThemePlugin(config.plugins);
  const hook = themePlugin.transformIndexHtml;
  const transform = typeof hook === "function" ? hook : hook?.handler;
  if (transform === undefined) {
    throw new Error(`${THEME_PLUGIN} has no transformIndexHtml hook`);
  }
  // The hook only rewrites the template markers; the build context is unused.
  builtHtml = (transform as unknown as (html: string) => string)(template);
}, 60_000);

/** The attribute value of the first matching tag, or null. */
function attributeValue(markup: string, pattern: RegExp): string | null {
  return pattern.exec(markup)?.[1] ?? null;
}

describe("built index.html theme metadata", () => {
  test("the template carries markers, not hardcoded metadata", () => {
    expect(template).toContain('lang="%APP_LANG%"');
    expect(template).toContain('content="%PAGE_SURFACE%"');
    expect(template).not.toMatch(/name="theme-color"\s+content="#/);
  });

  test("links the static web app manifest", () => {
    // No PWA plugin emits an asset any more; the shell links the file that
    // `public/` copies to `dist/` untouched.
    expect(template).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
  });

  test("takes html lang and theme-color from the palette module", () => {
    expect(attributeValue(builtHtml, /<html[^>]*\blang="([^"]*)"/)).toBe(APP_LANG);
    expect(
      attributeValue(
        builtHtml,
        /<meta\s+name="theme-color"\s+content="([^"]*)"/,
      ),
    ).toBe(PAGE_SURFACE);
  });

  test("leaves no unsubstituted template markers", () => {
    expect(builtHtml).not.toContain("%APP_LANG%");
    expect(builtHtml).not.toContain("%PAGE_SURFACE%");
  });
});

describe("shipped web app manifest", () => {
  test("uses the page surface for theme and background colour", () => {
    expect(manifest["theme_color"]).toBe(PAGE_SURFACE);
    expect(manifest["background_color"]).toBe(PAGE_SURFACE);
  });

  test("declares the same language as the html shell", () => {
    const manifestLang = manifest["lang"];
    if (typeof manifestLang !== "string") {
      throw new Error("the manifest declares no lang");
    }
    expect(manifestLang).toBe(APP_LANG);
    expect(attributeValue(builtHtml, /<html[^>]*\blang="([^"]*)"/)).toBe(
      manifestLang,
    );
  });

  test("carries no stale slate literal", () => {
    // slate-900 was the pre-fix theme-color/background and the source of the
    // slate-900 vs slate-950 mismatch; the metadata must not name it again.
    const preFixSlate = "#0f172a";
    expect(PAGE_SURFACE).not.toBe(preFixSlate);

    expect(manifestSource.toLowerCase()).not.toContain(preFixSlate);
    expect(builtHtml.toLowerCase()).not.toContain(preFixSlate);

    // Every hex colour left in the metadata is the derived page surface.
    const metadataHexes = `${builtHtml}\n${manifestSource}`.match(/#[\da-f]{6}\b/gi) ?? [];
    expect(metadataHexes.length).toBeGreaterThan(0);
    for (const hex of metadataHexes) {
      expect(hex.toLowerCase(), "unexpected literal colour in built metadata").toBe(
        PAGE_SURFACE.toLowerCase(),
      );
    }
  });
});

describe("build-start manifest drift guard", () => {
  test("registers the guard on the theme plugin", () => {
    expect(typeof themePlugin.buildStart).toBe("function");
  });

  test("accepts the shipped manifest", () => {
    expect(runGuard(themePlugin)).toEqual([]);
  });

  test("fails the build when the static manifest drifts from the palette", async () => {
    const sandbox = createWebSandbox();
    try {
      const shipped = JSON.parse(readFileSync(sandbox.manifestPath, "utf8")) as {
        lang: string;
        background_color: string;
        theme_color: string;
      };
      const drifted = {
        ...shipped,
        lang: "en",
        background_color: "#0f172a",
        theme_color: "#0f172a",
      };
      writeFileSync(sandbox.manifestPath, `${JSON.stringify(drifted, null, 2)}\n`);

      // The config in the sandbox resolves its manifest path relative to
      // itself, so the guard reads the drifted copy and the tracked file is
      // never involved. The plugin code is the one the real build runs.
      const specifier = `${join(sandbox.webRoot, "vite.config.ts")}?manifest-drift-guard`;
      const freshConfig = (await import(specifier)) as {
        default: { plugins?: ReadonlyArray<unknown> };
      };
      const messages = runGuard(findThemePlugin(freshConfig.default.plugins ?? []));

      expect(messages).toHaveLength(3);
      expect(messages[0]).toContain("public/manifest.webmanifest");
      expect(messages[0]).toContain('"lang" is "en"');
      expect(messages[1]).toContain('"background_color" is "#0f172a"');
      expect(messages[2]).toContain('"theme_color" is "#0f172a"');
      // The drift stayed in the sandbox.
      expect(readFileSync(MANIFEST_PATH, "utf8")).toBe(manifestSource);
    } finally {
      sandbox.remove();
    }
  });
});
