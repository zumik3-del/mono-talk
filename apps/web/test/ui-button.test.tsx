import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";

/**
 * `Button` and `IconButton` from the primitive layer (#2848): variant/size
 * classes, disabled and busy state, the anchor flavour and the 44px hit area.
 * The 44px guarantee is a class guarantee (`min-h-11` / `size-11`), because the
 * suites render without Tailwind.
 */

type ButtonModule = typeof import("../src/components/ui/Button");
type IconButtonModule = typeof import("../src/components/ui/IconButton");
type CnModule = typeof import("../src/components/ui/cn");

let Button: ButtonModule["Button"];
let IconButton: IconButtonModule["IconButton"];
let cn: CnModule["cn"];
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ createRoot } = await import("react-dom/client"));
  ({ Button } = await import("../src/components/ui/Button"));
  ({ IconButton } = await import("../src/components/ui/IconButton"));
  ({ cn } = await import("../src/components/ui/cn"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: Root | null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = null;
});

afterEach(async () => {
  await unmount();
  container.remove();
});

async function mount(element: ReactElement): Promise<void> {
  if (root !== null) {
    throw new Error("unmount the previous tree first");
  }
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
}

async function unmount(): Promise<void> {
  if (root === null) {
    return;
  }
  const mounted = root;
  root = null;
  await act(async () => {
    mounted.unmount();
  });
}

function button(): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>("button");
  if (element === null) {
    throw new Error("a button must be rendered");
  }
  return element;
}

async function click(target: Element): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new globalThis.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

const VARIANTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["primary", ["border-accent", "bg-accent", "text-on-accent"]],
  ["secondary", ["border-line-strong", "bg-surface-raised", "text-primary"]],
  ["danger", ["border-danger", "bg-danger", "text-on-accent"]],
  ["danger-quiet", ["border-danger-line", "bg-transparent", "text-danger-fg"]],
  ["ghost", ["border-transparent", "bg-transparent", "text-secondary"]],
];

const SIZES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["xs", ["px-2.5", "text-xs"]],
  ["sm", ["px-3", "text-sm"]],
  ["md", ["px-4", "text-sm"]],
];

function expectClasses(element: Element, classes: readonly string[]): void {
  for (const name of classes) {
    expect({ class: name, present: element.classList.contains(name) }).toEqual({
      class: name,
      present: true,
    });
  }
}

describe("cn", () => {
  test("joins truthy parts and drops every empty value", () => {
    expect(cn("a", false, null, undefined, "", "b")).toBe("a b");
    expect(cn()).toBe("");
  });
});

describe("Button button flavour", () => {
  test("defaults to a primary sm button with a 44px minimum height", async () => {
    await mount(createElement(Button, null, "Join"));

    const element = button();
    expect(element.getAttribute("type")).toBe("button");
    expect(element.textContent).toBe("Join");
    expectClasses(element, [
      "min-h-11",
      "inline-flex",
      "items-center",
      "justify-center",
      "rounded-lg",
      "border",
      "font-semibold",
      "px-3",
      "text-sm",
      "border-accent",
      "bg-accent",
      "text-on-accent",
    ]);
    // One focus ring, disabled and busy visuals are defined once in the base.
    expectClasses(element, [
      "focus-visible:ring-2",
      "focus-visible:ring-focus",
      "disabled:opacity-50",
      "aria-busy:opacity-60",
    ]);
    expect(element.hasAttribute("disabled")).toBe(false);
    expect(element.hasAttribute("aria-busy")).toBe(false);
  });

  for (const [variant, classes] of VARIANTS) {
    test(`renders the ${variant} variant classes`, async () => {
      await mount(createElement(Button, { variant }, variant));

      const element = button();
      expectClasses(element, classes);
      // The variant replaces the default accent fill instead of stacking on it.
      if (variant !== "primary") {
        expect(element.classList.contains("bg-accent")).toBe(false);
      }
    });
  }

  for (const [size, classes] of SIZES) {
    test(`renders the ${size} size and keeps the 44px tap target`, async () => {
      await mount(createElement(Button, { size }, size));

      const element = button();
      expectClasses(element, [...classes, "min-h-11"]);
      expect(element.classList.contains("min-h-[60px]")).toBe(false);
    });
  }

  test("the lg size raises the tap target to 60px and drops the 44px one", async () => {
    await mount(createElement(Button, { size: "lg" }, "Leave"));

    const element = button();
    expectClasses(element, ["min-h-[60px]", "px-3", "text-sm"]);
    expect(element.classList.contains("min-h-11")).toBe(false);
  });

  for (const [shape, expected] of [
    [undefined, "rounded-lg"],
    ["square", "rounded-lg"],
    ["pill", "rounded-full"],
  ] as const) {
    test(`shape ${shape ?? "default"} is ${expected} and never the other corner`, async () => {
      await mount(createElement(Button, { shape }, "Join"));

      const element = button();
      expect(element.classList.contains(expected)).toBe(true);
      expect(
        element.classList.contains(
          expected === "rounded-lg" ? "rounded-full" : "rounded-lg",
        ),
      ).toBe(false);
    });
  }

  test("a square pill-free button keeps rounded-lg", async () => {
    await mount(createElement(Button, null, "Join"));

    expect(button().classList.contains("rounded-lg")).toBe(true);
    expect(button().classList.contains("rounded-full")).toBe(false);
  });

  test("shape never reaches the DOM as an attribute", async () => {
    await mount(createElement(Button, { shape: "pill" }, "Join"));

    const element = button();
    expect(element.hasAttribute("shape")).toBe(false);
    expect(element.getAttribute("shape")).toBeNull();
    await unmount();

    await mount(
      createElement(Button, { href: "/rooms", shape: "pill" }, "Browse"),
    );

    const anchor = container.querySelector("a");
    if (anchor === null) {
      throw new Error("href must render an anchor");
    }
    expect(anchor.hasAttribute("shape")).toBe(false);
    expect(anchor.getAttribute("shape")).toBeNull();
  });

  test("a pill anchor carries the same corner and height classes as a pill button", async () => {
    await mount(
      createElement(
        Button,
        { shape: "pill", size: "lg", variant: "secondary" },
        "Go",
      ),
    );

    const buttonElement = button();
    const buttonClasses = [...buttonElement.classList].sort();
    await unmount();

    await mount(
      createElement(
        Button,
        { href: "/rooms", shape: "pill", size: "lg", variant: "secondary" },
        "Go",
      ),
    );

    const anchor = container.querySelector("a");
    if (anchor === null) {
      throw new Error("href must render an anchor");
    }
    expect([...anchor.classList].sort()).toEqual(buttonClasses);
    expect(anchor.classList.contains("rounded-full")).toBe(true);
    expect(anchor.classList.contains("min-h-[60px]")).toBe(true);
  });

  test("disabled sets the native attribute and still renders the label", async () => {
    await mount(createElement(Button, { disabled: true }, "Leave"));

    const element = button();
    expect(element.disabled).toBe(true);
    expect(element.hasAttribute("disabled")).toBe(true);
    expect(element.hasAttribute("aria-busy")).toBe(false);
    expect(element.textContent).toBe("Leave");
  });

  test("busy disables the control, sets aria-busy and shows an aria-hidden spinner", async () => {
    await mount(createElement(Button, { busy: true }, "Saving"));

    const element = button();
    expect(element.disabled).toBe(true);
    expect(element.getAttribute("aria-busy")).toBe("true");
    expect(element.textContent).toBe("Saving");
    const spinner = element.querySelector("span");
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute("aria-hidden")).toBe("true");
    expect(spinner?.classList.contains("animate-spin")).toBe(true);
  });

  test("merges className after the token classes and honours type and click", async () => {
    let clicks = 0;
    await mount(
      createElement(
        Button,
        {
          type: "submit",
          className: "w-full",
          onClick: () => {
            clicks += 1;
          },
        },
        "Create",
      ),
    );

    const element = button();
    expect(element.getAttribute("type")).toBe("submit");
    expect(element.classList.contains("w-full")).toBe(true);
    await click(element);
    expect(clicks).toBe(1);
  });

  test("children are optional", async () => {
    await mount(createElement(Button, null));

    expect(button().textContent).toBe("");
  });
});

describe("Button anchor flavour", () => {
  test("href renders an anchor with the identical token classes", async () => {
    await mount(
      createElement(
        Button,
        { href: "/rooms", variant: "secondary", size: "md", target: "_blank" },
        "Browse",
      ),
    );

    const anchor = container.querySelector("a");
    if (anchor === null) {
      throw new Error("href must render an anchor");
    }
    expect(anchor.getAttribute("href")).toBe("/rooms");
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("role")).toBeNull();
    expectClasses(anchor, [
      "min-h-11",
      "inline-flex",
      "items-center",
      "justify-center",
      "rounded-lg",
      "border",
      "px-4",
      "text-sm",
      "border-line-strong",
      "bg-surface-raised",
      "text-primary",
    ]);
    expect(anchor.hasAttribute("type")).toBe(false);
    expect(anchor.hasAttribute("disabled")).toBe(false);
    expect(container.querySelector("button")).toBeNull();
  });

  test("a busy anchor loses href and reports aria-busy plus aria-disabled", async () => {
    await mount(createElement(Button, { href: "/rooms", busy: true }, "Browse"));

    const anchor = container.querySelector("a");
    if (anchor === null) {
      throw new Error("href must render an anchor");
    }
    expect(anchor.hasAttribute("href")).toBe(false);
    expect(anchor.getAttribute("aria-busy")).toBe("true");
    expect(anchor.getAttribute("aria-disabled")).toBe("true");
    expect(anchor.querySelector("span")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });

  test("clicking the anchor runs its handler", async () => {
    let clicks = 0;
    await mount(
      createElement(
        Button,
        {
          href: "/rooms",
          onClick: (event: { preventDefault: () => void }) => {
            event.preventDefault();
            clicks += 1;
          },
        },
        "Browse",
      ),
    );

    const anchor = container.querySelector("a");
    if (anchor === null) {
      throw new Error("href must render an anchor");
    }
    await click(anchor);
    expect(clicks).toBe(1);
  });
});

describe("IconButton", () => {
  test("label becomes the accessible name", async () => {
    await mount(createElement(IconButton, { label: "Close dialog" }, "✕"));

    const element = button();
    expect(element.getAttribute("aria-label")).toBe("Close dialog");
    expect(element.textContent).toBe("✕");
    expect(element.getAttribute("type")).toBe("button");
  });

  test("the hit area is a fixed 44x44 square on every variant", async () => {
    for (const variant of ["ghost", "secondary", "danger"] as const) {
      await mount(createElement(IconButton, { label: "More", variant }, "⋯"));

      const element = button();
      expectClasses(element, ["inline-grid", "size-11", "shrink-0", "rounded-lg"]);
      expectClasses(element, ["focus-visible:ring-2", "disabled:opacity-50"]);
      // Nothing may shrink or override the square target.
      expect(element.classList.contains("size-8")).toBe(false);
      await unmount();
    }
  });

  test("renders the ghost, secondary and danger variant classes", async () => {
    for (const [variant, classes] of [
      ["ghost", ["border-transparent", "text-secondary"]],
      ["secondary", ["border-line-strong", "bg-surface-raised", "text-primary"]],
      ["danger", ["border-danger-line", "text-danger-fg", "bg-transparent"]],
    ] as const) {
      await mount(createElement(IconButton, { label: "Action", variant }, "x"));

      expectClasses(button(), classes);
      await unmount();
    }
  });

  test("the glyph is decorative: its wrapper is aria-hidden", async () => {
    await mount(createElement(IconButton, { label: "Close" }, "✕"));

    const wrapper = button().querySelector("span");
    expect(wrapper).not.toBeNull();
    expect(wrapper?.getAttribute("aria-hidden")).toBe("true");
  });

  test("disabled sets the native attribute and the handler does not fire", async () => {
    let clicks = 0;
    await mount(
      createElement(
        IconButton,
        {
          label: "Close",
          disabled: true,
          onClick: () => {
            clicks += 1;
          },
        },
        "✕",
      ),
    );

    const element = button();
    expect(element.disabled).toBe(true);
    await click(element);
    expect(clicks).toBe(0);
  });

  test("className and testId are applied to the button", async () => {
    await mount(
      createElement(
        IconButton,
        { label: "Close", className: "-mt-1", testId: "close" },
        "✕",
      ),
    );

    const element = button();
    expect(element.classList.contains("-mt-1")).toBe(true);
    expect(element.getAttribute("data-testid")).toBe("close");
  });
});
