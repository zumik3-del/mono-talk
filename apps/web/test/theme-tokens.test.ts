import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_LANG, PAGE_SURFACE } from "../src/theme/palette";

/**
 * The default theme token set after #2841: semantic custom properties that
 * reproduce the pre-theme slate/emerald/rose/amber/sky palette, the two
 * documented contrast exceptions (faint text, placeholders), the status
 * aliases and the Tailwind `@theme inline` mapping.
 *
 * The stylesheet is the source of truth, so the assertions read and parse it
 * rather than duplicating its values in markup or in the components.
 */

const THEME_CSS_PATH = join(import.meta.dir, "..", "src", "theme", "default.css");
const CSS = readFileSync(THEME_CSS_PATH, "utf8");
/** Comments name palette classes; strip them so hex text in prose cannot satisfy a check. */
const CSS_WITHOUT_COMMENTS = CSS.replace(/\/\*[\s\S]*?\*\//g, "");

function block(selector: RegExp, name: string): string {
  const match = selector.exec(CSS_WITHOUT_COMMENTS);
  if (match === null || match[1] === undefined) {
    throw new Error(`default.css has no ${name} block`);
  }
  return match[1];
}

function declarations(source: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const [, property, value] of source.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (property !== undefined && value !== undefined) {
      parsed.set(property, value.trim());
    }
  }
  return parsed;
}

/** `:root` and `:root[data-theme="default"]` share one declaration block. */
const TOKENS = declarations(
  block(/:root,\s*\n\s*:root\[data-theme="default"\]\s*\{([\s\S]*?)\}/, "token"),
);
/** Tailwind v4 colour utilities, taken from the `inline` block only. */
const THEME_MAPPING = declarations(block(/@theme\s+inline\s*\{([\s\S]*?)\}/, "@theme inline"));

/** Pre-theme palette, one source for the expected values (Tailwind v4 names). */
const PALETTE = {
  "slate-100": "#f1f5f9",
  "slate-300": "#cbd5e1",
  "slate-400": "#94a3b8",
  "slate-500": "#64748b",
  "slate-600": "#475569",
  "slate-700": "#334155",
  "slate-800": "#1e293b",
  "slate-900": "#0f172a",
  "slate-950": "#020617",
  "emerald-400": "#34d399",
  "emerald-500": "#10b981",
  "emerald-700": "#047857",
  "rose-300": "#fda4af",
  "rose-400": "#fb7185",
  "rose-500": "#f43f5e",
  "rose-800": "#9f1239",
  "amber-300": "#fcd34d",
  "amber-500": "#f59e0b",
  "amber-800": "#92400e",
  "sky-300": "#7dd3fc",
  "sky-500": "#0ea5e9",
  "sky-800": "#075985",
} as const;

/** Token name -> palette entry, for the values the pre-theme stylesheet used. */
const EXPECTED_PALETTE: ReadonlyArray<readonly [string, keyof typeof PALETTE]> = [
  // Surfaces
  ["--surface-page", "slate-950"],
  ["--surface-panel", "slate-900"],
  ["--surface-raised", "slate-800"],
  // Borders
  ["--line", "slate-700"],
  ["--line-strong", "slate-600"],
  ["--line-faint", "slate-800"],
  // Text levels
  ["--text-primary", "slate-100"],
  ["--text-secondary", "slate-300"],
  ["--text-muted", "slate-400"],
  ["--text-on-accent", "slate-950"],
  // Tones: the fg/line halves and the plain tone value
  ["--accent", "emerald-500"],
  ["--accent-fg", "emerald-400"],
  ["--accent-line", "emerald-700"],
  ["--danger", "rose-500"],
  ["--danger-fg", "rose-300"],
  ["--danger-line", "rose-800"],
  ["--warning", "amber-500"],
  ["--warning-fg", "amber-300"],
  ["--warning-line", "amber-800"],
  ["--info", "sky-500"],
  ["--info-fg", "sky-300"],
  ["--info-line", "sky-800"],
  ["--neutral", "slate-700"],
  ["--neutral-fg", "slate-300"],
  ["--neutral-line", "slate-600"],
  // Focus ring and mic states
  ["--focus-ring", "emerald-400"],
  ["--mic-muted", "rose-400"],
  ["--mic-silent", "slate-500"],
  ["--mic-speaking", "emerald-400"],
];

/** Translucent fills and the two contrast exceptions, compared literally. */
const EXPECTED_LITERAL: ReadonlyArray<readonly [string, string]> = [
  ["--surface-sunken", "rgb(51 65 85 / 0.3)"],
  ["--surface-soft", "rgb(15 23 42 / 0.6)"],
  ["--surface-overlay", "rgb(2 6 23 / 0.8)"],
  ["--accent-wash", "rgb(16 185 129 / 0.15)"],
  ["--danger-wash", "rgb(76 5 25 / 0.4)"],
  ["--warning-wash", "rgb(69 26 3 / 0.4)"],
  ["--info-wash", "rgb(8 47 73 / 0.4)"],
  ["--neutral-wash", "rgb(51 65 85 / 0.3)"],
  ["--text-faint", "#74859e"],
  ["--text-placeholder", PALETTE["slate-500"]],
];

const REQUIRED_TOKENS: readonly string[] = [
  "--surface-page",
  "--surface-panel",
  "--surface-raised",
  "--surface-sunken",
  "--surface-soft",
  "--surface-overlay",
  "--line",
  "--line-strong",
  "--line-faint",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--text-faint",
  "--text-on-accent",
  "--text-placeholder",
  "--accent",
  "--accent-fg",
  "--accent-line",
  "--accent-wash",
  "--danger",
  "--danger-fg",
  "--danger-line",
  "--danger-wash",
  "--warning",
  "--warning-fg",
  "--warning-line",
  "--warning-wash",
  "--info",
  "--info-fg",
  "--info-line",
  "--info-wash",
  "--neutral",
  "--neutral-fg",
  "--neutral-line",
  "--neutral-wash",
  "--focus-ring",
  "--mic-muted",
  "--mic-silent",
  "--mic-speaking",
];

/** Status aliases: each state forwards to its tone token. */
const STATUS_TONES: ReadonlyArray<readonly [string, string]> = [
  ["idle", "neutral"],
  ["ok", "accent"],
  ["warning", "warning"],
  ["error", "danger"],
  ["info", "info"],
];

/** Utilities the components will use after the sweep (AC: literal class names). */
const REQUIRED_UTILITIES: readonly string[] = [
  "--color-surface",
  "--color-surface-panel",
  "--color-surface-raised",
  "--color-surface-sunken",
  "--color-surface-soft",
  "--color-surface-overlay",
  "--color-line",
  "--color-line-strong",
  "--color-line-faint",
  "--color-primary",
  "--color-secondary",
  "--color-muted",
  "--color-faint",
  "--color-on-accent",
  "--color-placeholder",
  "--color-accent",
  "--color-accent-fg",
  "--color-accent-line",
  "--color-accent-wash",
  "--color-danger",
  "--color-danger-fg",
  "--color-danger-line",
  "--color-danger-wash",
  "--color-warning",
  "--color-warning-fg",
  "--color-warning-line",
  "--color-warning-wash",
  "--color-info",
  "--color-info-fg",
  "--color-info-line",
  "--color-info-wash",
  "--color-neutral",
  "--color-neutral-fg",
  "--color-neutral-line",
  "--color-neutral-wash",
  "--color-focus",
  "--color-mic-muted",
  "--color-mic-silent",
  "--color-mic-speaking",
  "--color-status-idle",
  "--color-status-idle-fg",
  "--color-status-idle-line",
  "--color-status-idle-wash",
  "--color-status-ok",
  "--color-status-ok-fg",
  "--color-status-ok-line",
  "--color-status-ok-wash",
  "--color-status-warning",
  "--color-status-warning-fg",
  "--color-status-warning-line",
  "--color-status-warning-wash",
  "--color-status-error",
  "--color-status-error-fg",
  "--color-status-error-line",
  "--color-status-error-wash",
  "--color-status-info",
  "--color-status-info-fg",
  "--color-status-info-line",
  "--color-status-info-wash",
];

function tokenValue(token: string): string {
  const value = TOKENS.get(token);
  if (value === undefined) {
    throw new Error(`default.css has no ${token} token`);
  }
  return value;
}

function hexToRgb(hex: string): readonly [number, number, number] {
  const match = /^#([\da-f]{6})$/i.exec(hex);
  const digits = match?.[1];
  if (digits === undefined) {
    throw new Error(`not a six-digit hex colour: ${hex}`);
  }
  const value = Number.parseInt(digits, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** WCAG 2.x relative luminance of an opaque sRGB colour. */
function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two opaque sRGB colours. */
function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("default theme token set", () => {
  test("declares every surface, border, text, tone, mic and focus token", () => {
    expect(REQUIRED_TOKENS.filter((token) => !TOKENS.has(token))).toEqual([]);
  });

  test("declares the status aliases for all five call states", () => {
    for (const [state, tone] of STATUS_TONES) {
      for (const suffix of ["", "-fg", "-line", "-wash"]) {
        const token = `--status-${state}${suffix}`;
        expect(tokenValue(token), token).toBe(`var(--${tone}${suffix})`);
      }
    }
  });

  test("keeps the pre-theme palette for surfaces, lines, text and tones", () => {
    for (const [token, paletteName] of EXPECTED_PALETTE) {
      expect(tokenValue(token), `${token} should be ${paletteName}`).toBe(
        PALETTE[paletteName],
      );
    }
  });

  test("keeps the pre-theme translucent fills and the contrast exceptions", () => {
    for (const [token, expected] of EXPECTED_LITERAL) {
      expect(tokenValue(token), token).toBe(expected);
    }
  });

  test("defines the page surface once and shares it with the manifest source", () => {
    expect(PAGE_SURFACE).toBe(tokenValue("--surface-page"));
    expect(PAGE_SURFACE).toMatch(/^#[\da-f]{6}$/i);
  });

  test("declares a manifest language", () => {
    expect(APP_LANG.trim().length).toBeGreaterThan(0);
  });

  test("maps every token to a Tailwind utility that references it", () => {
    expect(
      REQUIRED_UTILITIES.filter((utility) => !THEME_MAPPING.has(utility)),
    ).toEqual([]);

    for (const [utility, value] of THEME_MAPPING) {
      const reference = /^var\((--[\w-]+)\)$/.exec(value);
      expect(reference, `${utility} must reference a token, got ${value}`).not.toBeNull();
      const token = reference?.[1] ?? "";
      expect(TOKENS.has(token), `${utility} references the undeclared ${token}`).toBe(
        true,
      );
    }
  });
});

describe("text contrast exceptions", () => {
  test("faint text clears WCAG AA on the page background", () => {
    const ratio = contrastRatio(tokenValue("--text-faint"), tokenValue("--surface-page"));
    expect(ratio, `--text-faint on --surface-page is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });

  test("faint text clears WCAG AA on a panel surface too", () => {
    // After #2854: faint hints ("empty state", timestamps, helper lines) also
    // sit inside cards, so the token must clear 4.5:1 on `--surface-panel` and
    // not only on the page.
    const ratio = contrastRatio(
      tokenValue("--text-faint"),
      tokenValue("--surface-panel"),
    );
    expect(
      ratio,
      `--text-faint on --surface-panel is ${ratio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  test("placeholders clear the 3:1 minimum on the input surface", () => {
    // Inputs sit on `--surface-panel` (mt-1 w-full bg-slate-900 in the forms).
    const ratio = contrastRatio(
      tokenValue("--text-placeholder"),
      tokenValue("--surface-panel"),
    );
    expect(
      ratio,
      `--text-placeholder on --surface-panel is ${ratio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(3);
  });

  test("the measured ratios match the values documented in the stylesheet", () => {
    // The token comment calls out 5.37:1 (faint on the page), 4.75:1 (faint on
    // a panel) and 3.75:1 (placeholder on a panel input).
    expect(
      contrastRatio(tokenValue("--text-faint"), tokenValue("--surface-page")),
    ).toBeCloseTo(5.37, 1);
    expect(
      contrastRatio(
        tokenValue("--text-faint"),
        tokenValue("--surface-panel"),
      ),
    ).toBeCloseTo(4.75, 1);
    expect(
      contrastRatio(
        tokenValue("--text-placeholder"),
        tokenValue("--surface-panel"),
      ),
    ).toBeCloseTo(3.75, 1);
  });

  test("the contrast check discriminates the pre-theme values", () => {
    // Sanity: the thresholds above would fail on the values they replaced, so
    // the two measurements are not passing by construction.
    expect(
      contrastRatio(PALETTE["slate-500"], tokenValue("--surface-page")),
    ).toBeLessThan(4.5);
    expect(
      contrastRatio(PALETTE["slate-600"], tokenValue("--surface-panel")),
    ).toBeLessThan(3);
    // The pre-#2854 faint value (#708097) still cleared the page but not the
    // panel, which is why the panel assertion is not a copy of the page one.
    expect(
      contrastRatio("#708097", tokenValue("--surface-page")),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio("#708097", tokenValue("--surface-panel")),
    ).toBeLessThan(4.5);
    // Faint text is no longer slate-500 nor its first contrast fix, and
    // placeholders are no longer slate-600.
    expect(tokenValue("--text-faint")).not.toBe(PALETTE["slate-500"]);
    expect(tokenValue("--text-faint")).not.toBe("#708097");
    expect(tokenValue("--text-placeholder")).not.toBe(PALETTE["slate-600"]);
  });
});
