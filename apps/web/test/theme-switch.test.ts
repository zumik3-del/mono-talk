import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * The single theme switch point after #2841: the shell registers one theme and
 * `applyTheme` marks `<html data-theme="default">` before the first render so
 * the token set in `theme/default.css` applies. The pre-fix revision had no
 * theme module, no registered id and no attribute on the root element.
 */

type ThemeModule = typeof import("../src/theme/theme");

let theme: ThemeModule;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  theme = await import("../src/theme/theme");
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

describe("theme switch point", () => {
  test("registers exactly one theme id", () => {
    expect(theme.THEMES).toHaveLength(1);
    expect(theme.THEMES[0]).toBe("default");
    // A second registered theme would need another token set; until then the
    // registry must not grow.
    expect([...theme.THEMES]).toEqual(["default"]);
  });

  test("the default id is the registered one", () => {
    expect(theme.DEFAULT_THEME).toBe("default");
    expect(theme.THEMES).toContain(theme.DEFAULT_THEME);
  });

  test("applyTheme marks the root element with the default theme", () => {
    theme.applyTheme();

    expect(document.documentElement.dataset.theme).toBe("default");
    expect(document.documentElement.getAttribute("data-theme")).toBe("default");
  });

  test("applyTheme accepts the registered id explicitly", () => {
    theme.applyTheme(theme.DEFAULT_THEME);

    expect(document.documentElement.getAttribute("data-theme")).toBe(
      theme.DEFAULT_THEME,
    );
  });

  test("repeated application is idempotent", () => {
    theme.applyTheme();
    const afterFirst = document.documentElement.attributes.length;

    theme.applyTheme();
    theme.applyTheme("default");

    expect(document.documentElement.getAttribute("data-theme")).toBe("default");
    expect(document.documentElement.dataset.theme).toBe("default");
    // Setting the same attribute again must not duplicate or accumulate state.
    expect(
      [...document.documentElement.attributes].filter(
        (attribute) => attribute.name === "data-theme",
      ),
    ).toHaveLength(1);
    expect(document.documentElement.attributes.length).toBe(afterFirst);
  });

  test("applyTheme leaves the rest of the root element alone", () => {
    const before = [...document.documentElement.attributes]
      .map((attribute) => `${attribute.name}=${attribute.value}`)
      .filter((attribute) => !attribute.startsWith("data-theme="));

    theme.applyTheme();

    const after = [...document.documentElement.attributes]
      .map((attribute) => `${attribute.name}=${attribute.value}`)
      .filter((attribute) => !attribute.startsWith("data-theme="));

    expect(after).toEqual(before);
    expect(document.documentElement.classList.length).toBe(0);
  });
});
