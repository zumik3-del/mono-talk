import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement, type RefObject } from "react";
import type { Root } from "react-dom/client";

/**
 * The `Dialog` modality contract from #2848: focus moves in, Tab/Shift+Tab
 * wrap, Escape and a backdrop click close while a panel click does not, focus
 * returns (including `returnFocusRef`) and body scroll is locked and restored.
 *
 * The suites render inline (no portal), so the backdrop is the dialog's parent
 * and the trigger can stay in the document outside the dialog tree.
 */

type DialogModule = typeof import("../src/components/ui/Dialog");

let Dialog: DialogModule["Dialog"];
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ createRoot } = await import("react-dom/client"));
  ({ Dialog } = await import("../src/components/ui/Dialog"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: Root | null;
let extras: HTMLElement[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  extras = [];
  root = null;
  document.body.style.overflow = "";
});

afterEach(async () => {
  await unmount();
  container.remove();
  for (const element of extras) {
    element.remove();
  }
  document.body.style.overflow = "";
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

/** A focusable trigger that lives outside the dialog's React tree. */
function opener(text: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = text;
  document.body.append(element);
  extras.push(element);
  return element;
}

function backdrop(): HTMLElement {
  const element = container.firstElementChild;
  if (!(element instanceof HTMLElement)) {
    throw new Error("the backdrop must be rendered");
  }
  return element;
}

function panel(): HTMLElement {
  const element = container.querySelector<HTMLElement>('[role="dialog"]');
  if (element === null) {
    throw new Error("the dialog panel must be rendered");
  }
  return element;
}

function closeButton(): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(
    '[data-testid="dialog-close"]',
  );
  if (element === null) {
    throw new Error("the close button must be rendered");
  }
  return element;
}

function keydown(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  return new globalThis.window.KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

async function press(target: EventTarget, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = keydown(target, init);
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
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

interface DialogElementOptions {
  readonly open: boolean;
  readonly onClose?: () => void;
  readonly width?: "sm" | "md" | "lg";
  readonly padding?: "none" | "md";
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly footer?: ReactElement;
  readonly children?: ReactElement;
  readonly testId?: string;
  readonly closeTestId?: string;
}

function dialogElement(options: DialogElementOptions): ReactElement {
  return createElement(Dialog, {
    open: options.open,
    onClose: options.onClose ?? (() => undefined),
    title: "Who is riding",
    closeLabel: "Close profile",
    width: options.width,
    padding: options.padding,
    initialFocusRef: options.initialFocusRef,
    returnFocusRef: options.returnFocusRef,
    footer: options.footer,
    testId: options.testId ?? "dialog-backdrop",
    closeTestId: options.closeTestId ?? "dialog-close",
    children: options.children ?? createElement("p", null, "Rider details"),
  });
}

describe("Dialog structure", () => {
  test("closed renders nothing and leaves body scroll untouched", async () => {
    await mount(dialogElement({ open: false }));

    expect(container.firstElementChild).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.style.overflow).toBe("");
  });

  test("the panel is a labelled modal dialog inside the backdrop", async () => {
    await mount(dialogElement({ open: true }));

    const panelElement = panel();
    expect(panelElement.getAttribute("aria-modal")).toBe("true");
    const labelledBy = panelElement.getAttribute("aria-labelledby");
    const heading = panelElement.querySelector("h2");
    if (heading === null) {
      throw new Error("the dialog title must render as a heading");
    }
    expect(labelledBy).not.toBeNull();
    expect(heading.id).toBe(labelledBy ?? "");
    expect(heading.textContent).toBe("Who is riding");
    expect(backdrop().contains(panelElement)).toBe(true);
    // Inline, never portalled: it stays a descendant of the trigger's tree.
    expect(container.contains(panelElement)).toBe(true);
    expect(panelElement.textContent).toContain("Rider details");
  });

  test("the close control is an icon button with the supplied accessible name", async () => {
    await mount(dialogElement({ open: true }));

    const close = closeButton();
    expect(close.getAttribute("aria-label")).toBe("Close profile");
    expect(close.classList.contains("size-11")).toBe(true);
    expect(container.querySelector('[data-testid="dialog-backdrop"]')).toBe(
      backdrop(),
    );
  });

  test("renders width, padding, footer and className options", async () => {
    for (const [width, marker] of [
      ["sm", "max-w-sm"],
      ["md", "max-w-md"],
      ["lg", "max-w-lg"],
    ] as const) {
      await mount(dialogElement({ open: true, width }));
      expect(panel().classList.contains(marker)).toBe(true);
      expect(panel().classList.contains("p-5")).toBe(true);
      await unmount();
    }

    await mount(
      dialogElement({
        open: true,
        padding: "none",
        footer: createElement("button", { type: "button" }, "Save"),
        closeTestId: "close-x",
      }),
    );
    expect(panel().classList.contains("p-5")).toBe(false);
    expect(panel().textContent).toContain("Save");
    const close = container.querySelector('[data-testid="close-x"]');
    expect(close).not.toBeNull();
    expect(close?.getAttribute("aria-label")).toBe("Close profile");
  });
});

describe("Dialog focus in", () => {
  test("focus moves to the close button on open", async () => {
    const trigger = opener("Open profile");
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    await mount(dialogElement({ open: true }));

    expect(document.activeElement).toBe(closeButton());
  });

  test("initialFocusRef overrides the default target", async () => {
    const inputRef = { current: null } as { current: HTMLInputElement | null };
    const trigger = opener("Open profile");
    trigger.focus();

    await mount(
      dialogElement({
        open: true,
        initialFocusRef: inputRef as RefObject<HTMLElement | null>,
        children: createElement("input", {
          ref: (element: HTMLInputElement | null) => {
            inputRef.current = element;
          },
        }),
      }),
    );

    const input = container.querySelector("input");
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    // The close button is not stolen back by the default path.
    expect(document.activeElement).not.toBe(closeButton());
  });
});

describe("Dialog Tab wrapping", () => {
  beforeEach(async () => {
    await mount(
      dialogElement({
        open: true,
        children: createElement("input", { "aria-label": "Display name" }),
        footer: createElement(
          "div",
          null,
          createElement("button", { type: "button" }, "Save"),
          createElement("button", { type: "button" }, "Cancel"),
        ),
      }),
    );
  });

  function lastFocusable(): HTMLElement {
    const buttons = Array.from(panel().querySelectorAll<HTMLElement>("button"));
    const element = buttons[buttons.length - 1];
    if (element === undefined) {
      throw new Error("the footer buttons must render");
    }
    return element;
  }

  test("Tab on the last control wraps to the first", async () => {
    const last = lastFocusable();
    last.focus();
    expect(document.activeElement).toBe(last);

    const event = await press(last, { key: "Tab" });

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton());
  });

  test("Shift+Tab on the first control wraps to the last", async () => {
    const first = closeButton();
    first.focus();

    const event = await press(first, { key: "Tab", shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastFocusable());
  });

  test("Tab in the middle of the trap is left to the browser", async () => {
    const input = container.querySelector<HTMLInputElement>("input");
    if (input === null) {
      throw new Error("the input must render");
    }
    input.focus();

    const event = await press(input, { key: "Tab" });

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  test("a focus outside the panel is pulled back inside on Tab and Shift+Tab", async () => {
    const outside = opener("Outside");
    outside.focus();

    const forward = await press(document, { key: "Tab" });
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton());

    outside.focus();
    const backward = await press(document, { key: "Tab", shiftKey: true });
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastFocusable());
  });

  test("with a single focusable control Tab keeps focus on that control", async () => {
    await unmount();
    await mount(dialogElement({ open: true }));

    const event = await press(closeButton(), { key: "Tab" });

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton());
  });
});

describe("Dialog closing", () => {
  test("Escape closes and consumes the key", async () => {
    let closes = 0;
    await mount(
      dialogElement({
        open: true,
        onClose: () => {
          closes += 1;
        },
      }),
    );

    const event = await press(document, { key: "Escape" });

    expect(event.defaultPrevented).toBe(true);
    expect(closes).toBe(1);
  });

  test("a closed dialog listens for nothing", async () => {
    let closes = 0;
    await mount(
      dialogElement({
        open: false,
        onClose: () => {
          closes += 1;
        },
      }),
    );

    await press(document, { key: "Escape" });

    expect(closes).toBe(0);
  });

  test("the close button closes", async () => {
    let closes = 0;
    await mount(
      dialogElement({
        open: true,
        onClose: () => {
          closes += 1;
        },
      }),
    );

    await click(closeButton());

    expect(closes).toBe(1);
  });

  test("a backdrop click closes, a panel or content click does not", async () => {
    let closes = 0;
    await mount(
      dialogElement({
        open: true,
        onClose: () => {
          closes += 1;
        },
      }),
    );

    await click(panel());
    expect(closes).toBe(0);

    const content = panel().querySelector("p");
    if (content === null) {
      throw new Error("the content must render");
    }
    await click(content);
    expect(closes).toBe(0);

    await click(backdrop());
    expect(closes).toBe(1);
  });

  test("closing unmounts the modal surface", async () => {
    await mount(dialogElement({ open: true }));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    await rerender(dialogElement({ open: false }));

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.firstElementChild).toBeNull();
  });
});

describe("Dialog focus return", () => {
  test("focus returns to the element that opened the dialog", async () => {
    const trigger = opener("Open profile");
    trigger.focus();

    await mount(dialogElement({ open: true }));
    expect(document.activeElement).toBe(closeButton());

    await rerender(dialogElement({ open: false }));

    expect(document.activeElement).toBe(trigger);
  });

  test("returnFocusRef wins over the previously focused element", async () => {
    const trigger = opener("Open profile");
    const fallback = opener("Fallback target");
    trigger.focus();
    const returnRef = { current: fallback } as RefObject<HTMLElement | null>;

    await mount(dialogElement({ open: true, returnFocusRef: returnRef }));
    await rerender(dialogElement({ open: false, returnFocusRef: returnRef }));

    expect(document.activeElement).toBe(fallback);
    expect(document.activeElement).not.toBe(trigger);
  });

  test("an unmounted opener is not resurrected and does not throw", async () => {
    const trigger = opener("Open profile");
    trigger.focus();

    await mount(dialogElement({ open: true }));
    trigger.remove();

    await rerender(dialogElement({ open: false }));

    expect(document.activeElement).not.toBe(trigger);
  });

  test("unmounting while open also restores focus", async () => {
    const trigger = opener("Open profile");
    trigger.focus();

    await mount(dialogElement({ open: true }));
    await unmount();

    expect(document.activeElement).toBe(trigger);
  });
});

describe("Dialog scroll lock", () => {
  test("locks body scroll while open and restores the previous value on close", async () => {
    document.body.style.overflow = "scroll";

    await mount(dialogElement({ open: true }));
    expect(document.body.style.overflow).toBe("hidden");

    await rerender(dialogElement({ open: true }));
    expect(document.body.style.overflow).toBe("hidden");

    await rerender(dialogElement({ open: false }));
    expect(document.body.style.overflow).toBe("scroll");
  });

  test("restores an empty overflow to empty", async () => {
    await mount(dialogElement({ open: true }));
    expect(document.body.style.overflow).toBe("hidden");

    await rerender(dialogElement({ open: false }));

    expect(document.body.style.overflow).toBe("");
  });

  test("unmounting while open releases the lock", async () => {
    await mount(dialogElement({ open: true }));
    expect(document.body.style.overflow).toBe("hidden");

    await unmount();

    expect(document.body.style.overflow).toBe("");
  });

  test("an initially closed dialog does not lock scroll", async () => {
    await mount(dialogElement({ open: false }));

    expect(document.body.style.overflow).toBe("");
  });
});
