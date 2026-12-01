import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The theme is only swappable while components speak tokens. This gate scans
 * the app's TSX for raw palette utilities (`bg-slate-900`, `text-rose-300`)
 * so a second theme cannot be defeated by one stray class. The semantic
 * `neutral` tone family is a declared token (`neutral`, `neutral-fg`,
 * `neutral-line`, `neutral-wash`); its numeric shades are the raw palette and
 * therefore rejected. Tailwind reads class names literally, so a text scan is
 * exact.
 */

const SRC = join(import.meta.dir, "..", "src");

/** `bg-slate-900`, `hover:text-rose-300/50`, `ring-offset-neutral-700`. */
const RAW_PALETTE =
  /\b(?:bg|text|border|ring|ring-offset|outline|divide|from|via|to|fill|stroke|placeholder|accent|caret|decoration|shadow|inset-shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}\b/g;

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory()
      ? tsxFiles(path)
      : path.endsWith(".tsx")
        ? [path]
        : [];
  });
}

function paletteHits(source: string): string[] {
  return [...source.matchAll(RAW_PALETTE)].flatMap((match) =>
    match[0] === undefined ? [] : [match[0]],
  );
}

describe("theme palette gate", () => {
  test("no component uses a raw palette utility", () => {
    const files = tsxFiles(SRC);
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap((file) =>
      paletteHits(readFileSync(file, "utf8")).map(
        (hit) => `${relative(SRC, file)}: ${hit}`,
      ),
    );
    expect(offenders, "use a semantic token utility instead").toEqual([]);
  });

  test("the gate flags raw shades but allows the neutral tone tokens", () => {
    expect(paletteHits('className="w-full bg-slate-900 text-rose-300"')).toEqual([
      "bg-slate-900",
      "text-rose-300",
    ]);
    expect(paletteHits('className="hover:bg-neutral-700"')).toEqual([
      "bg-neutral-700",
    ]);
    expect(
      paletteHits(
        'className="bg-neutral bg-neutral-wash text-neutral-fg border-neutral-line bg-surface-panel"',
      ),
    ).toEqual([]);
  });
});
