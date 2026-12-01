import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";

/**
 * `FormField` from #2848: label/control binding, the hidden-label variant and
 * the hint/error wiring through `aria-describedby` and `aria-invalid`.
 */

type FormFieldModule = typeof import("../src/components/ui/FormField");

let FormField: FormFieldModule["FormField"];
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/login" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ createRoot } = await import("react-dom/client"));
  ({ FormField } = await import("../src/components/ui/FormField"));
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
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
}

async function rerender(element: ReactElement): Promise<void> {
  if (root === null) {
    throw new Error("mount the tree first");
  }
  const mounted = root;
  await act(async () => {
    mounted.render(element);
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

function label(): HTMLLabelElement {
  const element = container.querySelector<HTMLLabelElement>("label");
  if (element === null) {
    throw new Error("the label must be rendered");
  }
  return element;
}

function input(): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>("input");
  if (element === null) {
    throw new Error("the input must be rendered");
  }
  return element;
}

function describedElement(element: HTMLInputElement): Element | null {
  const ids = element.getAttribute("aria-describedby");
  if (ids === null) {
    return null;
  }
  return document.getElementById(ids);
}

describe("FormField label", () => {
  test("the visible label binds to the control by id", async () => {
    await mount(createElement(FormField, { label: "Room name" }));

    const field = input();
    expect(field.id).not.toBe("");
    expect(label().getAttribute("for")).toBe(field.id);
    expect(label().textContent).toBe("Room name");
    expect(label().classList.contains("sr-only")).toBe(false);
    expect(label().classList.contains("text-xs")).toBe(true);
    expect(field.getAttribute("aria-labelledby")).toBeNull();
  });

  test("an explicit id is used for the pair and prefixes the message ids", async () => {
    await mount(
      createElement(FormField, { label: "Email", id: "email", hint: "We never share it" }),
    );

    expect(input().id).toBe("email");
    expect(label().getAttribute("for")).toBe("email");
    expect(input().getAttribute("aria-describedby")).toBe("email-hint");
    expect(document.getElementById("email-hint")?.textContent).toBe(
      "We never share it",
    );
  });

  test("distinct fields get distinct generated ids", async () => {
    await mount(
      createElement(
        "div",
        null,
        createElement(FormField, { label: "First" }),
        createElement(FormField, { label: "Second" }),
      ),
    );

    const fields = Array.from(container.querySelectorAll("input"));
    const labels = Array.from(container.querySelectorAll("label"));
    expect(fields).toHaveLength(2);
    expect(fields[0]?.id).not.toBe(fields[1]?.id);
    expect(labels[0]?.getAttribute("for")).toBe(fields[0]?.id ?? null);
    expect(labels[1]?.getAttribute("for")).toBe(fields[1]?.id ?? null);
  });

  test("hideLabel keeps the label as the accessible name but visually hidden", async () => {
    await mount(createElement(FormField, { label: "New room", hideLabel: true }));

    const field = input();
    expect(label().classList.contains("sr-only")).toBe(true);
    expect(label().getAttribute("for")).toBe(field.id);
    expect(label().textContent).toBe("New room");
    // sr-only is assistive-technology only; it must not be display:none.
    expect(label().classList.contains("hidden")).toBe(false);
  });
});

describe("FormField hint and error", () => {
  test("a hint is rendered and wired through aria-describedby without aria-invalid", async () => {
    await mount(
      createElement(FormField, { label: "Room name", hint: "Up to 40 characters" }),
    );

    const field = input();
    const hint = describedElement(field);
    expect(hint).not.toBeNull();
    expect(hint?.tagName).toBe("P");
    expect(hint?.textContent).toBe("Up to 40 characters");
    expect(hint?.id).toBe(`${field.id}-hint`);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.classList.contains("border-line-strong")).toBe(true);
  });

  test("an error sets aria-invalid, takes the description slot and the danger border", async () => {
    await mount(
      createElement(FormField, { label: "Email", error: "Enter a valid email" }),
    );

    const field = input();
    const error = describedElement(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(error).not.toBeNull();
    expect(error?.tagName).toBe("P");
    expect(error?.textContent).toBe("Enter a valid email");
    expect(error?.id).toBe(`${field.id}-error`);
    expect(error?.classList.contains("text-danger-fg")).toBe(true);
    expect(field.classList.contains("border-danger")).toBe(true);
    expect(field.classList.contains("border-line-strong")).toBe(false);
    expect(field.classList.contains("focus-visible:ring-danger")).toBe(true);
  });

  test("clearing the error drops aria-invalid and the description", async () => {
    await mount(
      createElement(FormField, { label: "Email", error: "Required" }),
    );
    expect(input().getAttribute("aria-invalid")).toBe("true");

    await rerender(createElement(FormField, { label: "Email" }));

    expect(input().hasAttribute("aria-invalid")).toBe(false);
    expect(input().hasAttribute("aria-describedby")).toBe(false);
    expect(container.querySelector("p")).toBeNull();
  });
});

describe("FormField description states", () => {
  const HINT = "Up to 40 characters";
  const ERROR = "Enter a valid email";

  /** The ids listed in `aria-describedby`, split on whitespace. */
  function describedByIds(field: HTMLInputElement): string[] {
    const listed = field.getAttribute("aria-describedby");
    return listed === null ? [] : listed.split(/\s+/).filter((id) => id !== "");
  }

  /** Resolves every id `aria-describedby` names; `null` marks a dangling one. */
  function describedElements(field: HTMLInputElement): Array<Element | null> {
    return describedByIds(field).map((id) => document.getElementById(id));
  }

  /**
   * Asserts the description contract for one state: `aria-describedby` lists
   * exactly the message ids that exist (as `<id>-<suffix>`, in order), every one
   * of them resolves to a rendered element, and nothing else is rendered.
   */
  function expectDescription(field: HTMLInputElement, suffixes: readonly string[]): void {
    const expected = suffixes.map((suffix) => `${field.id}-${suffix}`);
    expect(describedByIds(field)).toEqual(expected);
    const elements = describedElements(field);
    expect(elements).toHaveLength(expected.length);
    for (const [index, element] of elements.entries()) {
      expect(element, `aria-describedby id "${expected[index]}" is dangling`).not.toBeNull();
      expect(element?.tagName).toBe("P");
    }
    // The message slot renders exactly the elements that are referenced.
    expect(container.querySelectorAll("p")).toHaveLength(expected.length);
  }

  test("neither hint nor error: no description and no aria-invalid", async () => {
    await mount(createElement(FormField, { label: "Room name", id: "room" }));

    const field = input();
    expect(field.hasAttribute("aria-describedby")).toBe(false);
    expectDescription(field, []);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
  });

  test("hint only: aria-describedby is the hint and aria-invalid stays off", async () => {
    await mount(
      createElement(FormField, { label: "Room name", id: "room", hint: HINT }),
    );

    const field = input();
    expectDescription(field, ["hint"]);
    expect(describedElements(field)[0]?.textContent).toBe(HINT);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
  });

  test("error only: aria-describedby is the error and aria-invalid is set", async () => {
    await mount(
      createElement(FormField, { label: "Email", id: "email", error: ERROR }),
    );

    const field = input();
    expectDescription(field, ["error"]);
    expect(describedElements(field)[0]?.textContent).toBe(ERROR);
    expect(field.getAttribute("aria-invalid")).toBe("true");
  });

  test("hint and error: the error takes over the slot, hint id is not referenced", async () => {
    await mount(
      createElement(FormField, { label: "Email", id: "email", hint: HINT, error: ERROR }),
    );

    const field = input();
    // The hint is not rendered while an error is present, so its id must not be
    // listed: `email-hint` would resolve to nothing.
    expectDescription(field, ["error"]);
    expect(document.getElementById("email-hint")).toBeNull();
    expect(container.textContent).not.toContain(HINT);
    expect(describedElements(field)[0]?.textContent).toBe(ERROR);
    expect(field.getAttribute("aria-invalid")).toBe("true");
  });

  test("switching states keeps aria-describedby resolvable and aria-invalid in step", async () => {
    await mount(
      createElement(FormField, { label: "Email", id: "email", hint: HINT }),
    );
    expectDescription(input(), ["hint"]);
    expect(input().hasAttribute("aria-invalid")).toBe(false);

    await rerender(
      createElement(FormField, { label: "Email", id: "email", hint: HINT, error: ERROR }),
    );
    expectDescription(input(), ["error"]);
    expect(input().getAttribute("aria-invalid")).toBe("true");

    await rerender(
      createElement(FormField, { label: "Email", id: "email", hint: HINT }),
    );
    expectDescription(input(), ["hint"]);
    expect(input().hasAttribute("aria-invalid")).toBe(false);

    await rerender(createElement(FormField, { label: "Email", id: "email" }));
    expectDescription(input(), []);
    expect(input().hasAttribute("aria-invalid")).toBe(false);
  });
});

describe("FormField trailing control", () => {
  test("renders the control inside the field and reserves room for it", async () => {
    await mount(
      createElement(FormField, {
        label: "Room name",
        trailing: createElement(
          "button",
          { type: "button", "data-testid": "draw" },
          "Draw",
        ),
      }),
    );

    const field = input();
    const wrapper = field.parentElement;
    expect(wrapper?.className).toContain("relative");
    expect(wrapper?.contains(document.querySelector('[data-testid="draw"]'))).toBe(
      true,
    );
    expect(field.classList.contains("pr-12")).toBe(true);
  });

  test("without a trailing control nothing is reserved", async () => {
    await mount(createElement(FormField, { label: "Room name" }));

    const field = input();
    expect(field.classList.contains("pr-12")).toBe(false);
    expect(field.parentElement?.querySelector("button")).toBeNull();
  });

  test("the control keeps the 44px tap target", async () => {
    await mount(createElement(FormField, { label: "Room name" }));

    expect(input().classList.contains("min-h-11")).toBe(true);
  });
});

describe("FormField pass-through", () => {
  test("forwards type, placeholder, value, disabled, testId and wrapper className", async () => {
    await mount(
      createElement(FormField, {
        label: "Password",
        type: "password",
        placeholder: "••••••••",
        defaultValue: "secret",
        disabled: true,
        testId: "password-field",
        className: "max-w-sm",
      }),
    );

    const field = input();
    expect(field.getAttribute("type")).toBe("password");
    expect(field.getAttribute("placeholder")).toBe("••••••••");
    expect(field.value).toBe("secret");
    expect(field.disabled).toBe(true);
    expect(field.getAttribute("data-testid")).toBe("password-field");
    expect(container.firstElementChild?.classList.contains("max-w-sm")).toBe(
      true,
    );
    expect(container.firstElementChild?.classList.contains("flex-col")).toBe(
      true,
    );
  });
});
