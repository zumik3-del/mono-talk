import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_LANG, PAGE_SURFACE } from "../src/theme/palette";

/**
 * The web app manifest is a static file, and the build must emit no service
 * worker of any kind: the removal is a product decision, not an accident of
 * configuration. These tests run the real `vite build` and inspect its output,
 * and prove the theme guard fails when the manifest drifts from the palette.
 */

const webRoot = join(import.meta.dir, "..");
const manifestPath = join(webRoot, "public", "manifest.webmanifest");

const pristineManifest = readFileSync(manifestPath, "utf8");

const tempDirs: string[] = [];

interface BuildResult {
  readonly code: number;
  readonly output: string;
}

/** Runs the real production build into `outDir`. */
function build(outDir: string): BuildResult {
  const result = Bun.spawnSync({
    cmd: ["bun", "--bun", "vite", "build", "--outDir", outDir, "--emptyOutDir"],
    cwd: webRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    code: result.exitCode ?? -1,
    output: `${result.stdout.toString()}\n${result.stderr.toString()}`,
  };
}

function freshOutDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `mono-talk-${label}-`));
  tempDirs.push(dir);
  return dir;
}

/** All regular files under `dir`, as paths relative to it. */
function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(dir, path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

let distDir: string;

beforeAll(() => {
  distDir = freshOutDir("dist");
  const result = build(distDir);
  if (result.code !== 0) {
    throw new Error(`pristine build failed:\n${result.output}`);
  }
});

afterAll(() => {
  // The guard test mutates the manifest; never leave it drifted.
  writeFileSync(manifestPath, pristineManifest);
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the build emits no service worker", () => {
  test("dist has no worker, registration helper or precache manifest", () => {
    const files = listFiles(distDir);

    expect(
      files.filter((file) => /(^|\/)(sw|registerSW)\.js$/i.test(file)),
    ).toEqual([]);
    expect(files.filter((file) => /workbox-/i.test(file))).toEqual([]);
    expect(files.filter((file) => /precache/i.test(file))).toEqual([]);

    // The source tree must not smuggle a worker back in through `public/`.
    const publicFiles = existsSync(join(webRoot, "public"))
      ? listFiles(join(webRoot, "public"))
      : [];
    expect(
      publicFiles.filter((file) => /(^|\/)(sw|registerSW)\.js$/i.test(file)),
    ).toEqual([]);
  });

  test("the served graph contains no serviceWorker.register call", () => {
    const scripts = listFiles(distDir).filter((file) =>
      /\.(js|html|webmanifest)$/i.test(file),
    );
    expect(scripts.length).toBeGreaterThan(0);

    for (const file of scripts) {
      const text = readFileSync(join(distDir, file), "utf8");
      expect(text, `${file} registers a service worker`).not.toMatch(
        /serviceWorker\s*\.\s*register/,
      );
      expect(text, `${file} loads a registration helper`).not.toMatch(
        /registerSW/i,
      );
      expect(text, `${file} carries workbox/precache runtime`).not.toMatch(
        /workbox|precache/i,
      );
    }
  });
});

describe("the static manifest matches the palette module", () => {
  test("lang, theme_color and background_color equal the palette values", () => {
    const manifest = JSON.parse(pristineManifest) as Record<string, unknown>;
    expect(manifest.lang).toBe(APP_LANG);
    expect(manifest.theme_color).toBe(PAGE_SURFACE);
    expect(manifest.background_color).toBe(PAGE_SURFACE);
  });

  test("the html markers are filled from the same values", () => {
    const html = readFileSync(join(distDir, "index.html"), "utf8");
    expect(html).not.toContain("%APP_LANG%");
    expect(html).not.toContain("%PAGE_SURFACE%");
    expect(html).toContain(`<html lang="${APP_LANG}">`);
    expect(html).toContain(
      `<meta name="theme-color" content="${PAGE_SURFACE}" />`,
    );
    expect(html).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" />',
    );
  });

  test("dist ships the manifest untouched", () => {
    const builtPath = join(distDir, "manifest.webmanifest");
    expect(existsSync(builtPath)).toBe(true);
    expect(statSync(builtPath).size).toBe(Buffer.byteLength(pristineManifest));
    expect(JSON.parse(readFileSync(builtPath, "utf8"))).toEqual(
      JSON.parse(pristineManifest),
    );
  });

  for (const field of ["lang", "theme_color", "background_color"] as const) {
    test(`the build fails when the manifest drifts on ${field}`, () => {
      const drifted = JSON.parse(pristineManifest) as Record<string, unknown>;
      drifted[field] = field === "lang" ? "en" : "#ffffff";
      writeFileSync(manifestPath, `${JSON.stringify(drifted, null, 2)}\n`);
      try {
        const result = build(freshOutDir(`drift-${field}`));
        expect(result.code).not.toBe(0);
        expect(result.output).toContain(`"${field}"`);
        expect(result.output).toContain("manifest.webmanifest");
        expect(result.output).toContain("src/theme/palette.ts");
      } finally {
        writeFileSync(manifestPath, pristineManifest);
      }
    });
  }
});
