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
