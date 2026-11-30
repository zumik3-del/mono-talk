import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfig, type ResolvedConfig } from "vite";
import { APP_LANG, PAGE_SURFACE } from "../src/theme/palette";

/**
 * Built theme metadata after #2841: the html `lang`, the `theme-color` meta tag
 * and the web app manifest are filled from `src/theme/palette.ts` by the build
 * itself. The pre-fix revision shipped a literal `#0f172a` (slate-900) in both
 * the meta tag and the manifest while the page surface was slate-950, and the
 * manifest repeated the language by hand.
 *
 * The assertions drive the real vite config: its `transformIndexHtml` plugin
 * produces the built index.html, and the configured PWA plugin produces the
 * manifest it would write as an asset.
 */

const WEB_ROOT = join(import.meta.dir, "..");

/** `<meta name="theme-color">`, `lang=` and manifest asset of the real config. */
let template: string;
let builtHtml: string;
let manifestSource: string;
let manifest: Record<string, unknown>;

/** Minimal plugin context: the PWA build hook only emits assets through it. */
interface AssetSink {
  emitFile(asset: { fileName: string; source: unknown }): void;
}

interface PwaBuildPlugin {
  generateBundle: (
    this: AssetSink,
    options: unknown,
    bundle: Record<string, unknown>,
  ) => Promise<void> | void;
}

beforeAll(async () => {
  const config: ResolvedConfig = await resolveConfig(
    {
      root: WEB_ROOT,
      configFile: join(WEB_ROOT, "vite.config.ts"),
      logLevel: "silent",
      mode: "production",
    },
    "build",
  );

  template = readFileSync(join(WEB_ROOT, "index.html"), "utf8");

  const htmlPlugin = config.plugins.find(
    (plugin) => plugin.name === "mono-talk-theme-html",
  );
  if (htmlPlugin === undefined) {
    throw new Error("vite config registers no mono-talk-theme-html plugin");
  }
  const hook = htmlPlugin.transformIndexHtml;
  const transform =
    typeof hook === "function" ? hook : hook?.handler;
  if (transform === undefined) {
    throw new Error("mono-talk-theme-html has no transformIndexHtml hook");
  }
  // The hook only rewrites the template markers; the build context is unused.
  builtHtml = (
    transform as unknown as (html: string) => string
  )(template);

  const pwaPlugin = config.plugins.find(
    (plugin) => plugin.name === "vite-plugin-pwa:build",
  ) as unknown as PwaBuildPlugin | undefined;
  if (typeof pwaPlugin?.generateBundle !== "function") {
    throw new Error("vite config registers no vite-plugin-pwa:build plugin");
  }

  const emitted = new Map<string, unknown>();
  const sink: AssetSink = {
    emitFile(asset) {
      emitted.set(asset.fileName, asset.source);
    },
  };
  await pwaPlugin.generateBundle.call(sink, {}, {});

  const source = emitted.get("manifest.webmanifest");
  if (typeof source !== "string") {
    throw new Error("the PWA build emitted no manifest.webmanifest asset");
  }
  manifestSource = source;
  manifest = JSON.parse(source) as Record<string, unknown>;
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

describe("built web app manifest", () => {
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
