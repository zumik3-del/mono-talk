import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";

/**
 * Surface primitives from #2848: Card (including its real-button form),
 * Callout (tone roles and the action slot), Badge tones, Avatar image vs
 * initial with the speaking ring, EmptyState and ResultCard.
 */

type CardModule = typeof import("../src/components/ui/Card");
type CalloutModule = typeof import("../src/components/ui/Callout");
type BadgeModule = typeof import("../src/components/ui/Badge");
type AvatarModule = typeof import("../src/components/ui/Avatar");
type EmptyStateModule = typeof import("../src/components/ui/EmptyState");
type ResultCardModule = typeof import("../src/components/ui/ResultCard");

let Card: CardModule["Card"];
let Callout: CalloutModule["Callout"];
let Badge: BadgeModule["Badge"];
let Avatar: AvatarModule["Avatar"];
let EmptyState: EmptyStateModule["EmptyState"];
let ResultCard: ResultCardModule["ResultCard"];
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ createRoot } = await import("react-dom/client"));
  ({ Card } = await import("../src/components/ui/Card"));
  ({ Callout } = await import("../src/components/ui/Callout"));
  ({ Badge } = await import("../src/components/ui/Badge"));
  ({ Avatar } = await import("../src/components/ui/Avatar"));
  ({ EmptyState } = await import("../src/components/ui/EmptyState"));
  ({ ResultCard } = await import("../src/components/ui/ResultCard"));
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

function expectClasses(element: Element, classes: readonly string[]): void {
  for (const name of classes) {
    expect({ class: name, present: element.classList.contains(name) }).toEqual({
      class: name,
      present: true,
    });
  }
}

function first(): Element {
  const element = container.firstElementChild;
  if (element === null) {
    throw new Error("the component must render an element");
  }
  return element;
}

describe("Card", () => {
  test("defaults to a raised, md-padded div surface", async () => {
    await mount(createElement(Card, null, "Body"));

    const element = first();
    expect(element.tagName).toBe("DIV");
    expect(element.textContent).toBe("Body");
    expectClasses(element, [
      "rounded-2xl",
      "border",
      "border-line",
      "bg-surface-panel",
      "p-4",
    ]);
  });

  test("renders every padding option", async () => {
    for (const [padding, marker] of [
      ["none", null],
      ["sm", "p-3"],
      ["md", "p-4"],
      ["lg", "p-6"],
    ] as const) {
      await mount(createElement(Card, { padding }, padding));

      const element = first();
      if (marker === null) {
        expectClasses(element, ["rounded-2xl"]);
        for (const candidate of ["p-3", "p-4", "p-6"]) {
          expect(element.classList.contains(candidate)).toBe(false);
        }
      } else {
        expectClasses(element, [marker]);
      }
      await unmount();
    }
  });

  test("renders every variant's surface treatment", async () => {
    for (const [variant, classes] of [
      ["raised", ["border-line", "bg-surface-panel"]],
      ["flat", ["border-line-faint", "bg-surface-soft"]],
      ["interactive", ["border-line", "bg-surface-panel", "hover:bg-surface-sunken"]],
      ["dialog", ["border-line", "bg-surface-panel", "shadow-xl"]],
    ] as const) {
      await mount(createElement(Card, { variant }, variant));

      expectClasses(first(), classes);
      await unmount();
    }
  });

  test("interactive without onClick is only a visual treatment, not a button", async () => {
    await mount(createElement(Card, { variant: "interactive" }, "Row"));

    expect(first().tagName).toBe("DIV");
    expect(container.querySelector("button")).toBeNull();
  });

  test("onClick renders a real, keyboard-focusable button carrying the card classes", async () => {
    let clicks = 0;
    await mount(
      createElement(
        Card,
        {
          onClick: () => {
            clicks += 1;
          },
          "aria-label": "Open Sunday ride",
          testId: "room-card",
        },
        "Sunday ride",
      ),
    );

    const element = container.querySelector<HTMLButtonElement>("button");
    if (element === null) {
      throw new Error("an interactive card must render a button");
    }
    expect(element.getAttribute("type")).toBe("button");
    expect(element.getAttribute("aria-label")).toBe("Open Sunday ride");
    expect(element.getAttribute("data-testid")).toBe("room-card");
    expectClasses(element, ["rounded-2xl", "border", "bg-surface-panel", "p-4", "w-full", "text-left"]);
    expect(element.disabled).toBe(false);
    // Native buttons are tab reachable, which is the point of the element swap.
    element.focus();
    expect(document.activeElement).toBe(element);
    await click(element);
    expect(clicks).toBe(1);
  });

  test("disabled disables the native button form", async () => {
    let clicks = 0;
    await mount(
      createElement(
        Card,
        {
          onClick: () => {
            clicks += 1;
          },
          disabled: true,
        },
        "Row",
      ),
    );

    const element = container.querySelector<HTMLButtonElement>("button");
    if (element === null) {
      throw new Error("an interactive card must render a button");
    }
    expect(element.disabled).toBe(true);
    await click(element);
    expect(clicks).toBe(0);
  });
});

describe("Callout", () => {
  test("danger is an assertive live region, the softer tones a polite one", async () => {
    for (const [tone, role] of [
      ["neutral", "status"],
      ["info", "status"],
      ["warning", "status"],
      ["danger", "alert"],
    ] as const) {
      await mount(createElement(Callout, { tone }, `${tone} message`));

      expect(first().getAttribute("role")).toBe(role);
      expectClasses(first(), ["rounded-lg", "border", "text-sm"]);
      await unmount();
    }
  });

  test("each tone renders its token triple", async () => {
    for (const [tone, classes] of [
      ["neutral", ["border-neutral-line", "bg-neutral-wash", "text-neutral-fg"]],
      ["info", ["border-info-line", "bg-info-wash", "text-info-fg"]],
      ["warning", ["border-warning-line", "bg-warning-wash", "text-warning-fg"]],
      ["danger", ["border-danger-line", "bg-danger-wash", "text-danger-fg"]],
    ] as const) {
      await mount(createElement(Callout, { tone }, "message"));

      expectClasses(first(), classes);
      await unmount();
    }
  });

  test("role can be overridden or removed", async () => {
    await mount(createElement(Callout, { tone: "danger", role: "status" }, "note"));
    expect(first().getAttribute("role")).toBe("status");
    await unmount();

    await mount(createElement(Callout, { tone: "info", role: "none" }, "note"));
    expect(first().hasAttribute("role")).toBe(false);
  });

  test("title, message and the action slot all render", async () => {
    let retries = 0;
    await mount(
      createElement(
        Callout,
        {
          tone: "danger",
          title: "Connection lost",
          action: createElement("button", {
            type: "button",
            onClick: () => {
              retries += 1;
            },
          }, "Retry"),
        },
        "The call could not be restored.",
      ),
    );

    const callout = first();
    expect(callout.querySelector("p")?.textContent).toBe("Connection lost");
    expect(callout.textContent).toContain("The call could not be restored.");
    const action = callout.querySelector("button");
    if (action === null) {
      throw new Error("the action slot must render");
    }
    expect(action.textContent).toBe("Retry");
    await click(action);
    expect(retries).toBe(1);
  });

  test("omits the title and action slots when they are absent", async () => {
    await mount(createElement(Callout, null, "Just a note"));

    const callout = first();
    expect(callout.querySelector("p")).toBeNull();
    expect(callout.querySelector("button")).toBeNull();
    expect(callout.textContent).toBe("Just a note");
  });
});

describe("Badge", () => {
  test("defaults to the neutral span pill", async () => {
    await mount(createElement(Badge, null, "Owner"));

    const element = first();
    expect(element.tagName).toBe("SPAN");
    expect(element.textContent).toBe("Owner");
    expectClasses(element, [
      "inline-flex",
      "rounded-full",
      "border",
      "px-2",
      "py-0.5",
      "uppercase",
      "border-neutral-line",
      "text-neutral-fg",
    ]);
  });

  test("renders the accent and danger tones", async () => {
    for (const [tone, classes] of [
      ["accent", ["border-accent-line", "bg-accent-wash", "text-accent-fg"]],
      ["danger", ["border-danger-line", "bg-danger-wash", "text-danger-fg"]],
    ] as const) {
      await mount(createElement(Badge, { tone }, tone));

      expectClasses(first(), classes);
      await unmount();
    }
  });

  test("stays a span so it can live inside a button", async () => {
    await mount(
      createElement(
        "button",
        { type: "button" },
        createElement(Badge, { tone: "danger" }, "Live"),
      ),
    );

    expect(container.querySelector("button span")).not.toBeNull();
  });
});

describe("Avatar", () => {
  test("renders the picture as a decorative image", async () => {
    await mount(
      createElement(Avatar, {
        name: "Mira Rider",
        pictureUrl: "https://cdn.example/mira.png",
      }),
    );

    const element = first();
    const image = element.querySelector("img");
    if (image === null) {
      throw new Error("a picture URL must render an image");
    }
    expect(image.getAttribute("src")).toBe("https://cdn.example/mira.png");
    expect(image.getAttribute("alt")).toBe("");
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    // The initial is replaced, not stacked behind the picture.
    expect(element.textContent).toBe("");
  });

  test("falls back to the uppercased first character of the trimmed name", async () => {
    await mount(createElement(Avatar, { name: "  mira rider " }));

    expect(first().textContent).toBe("M");
    expect(first().querySelector("img")).toBeNull();
  });

  test("falls back to the initial for null and empty picture URLs", async () => {
    for (const pictureUrl of [null, ""]) {
      await mount(createElement(Avatar, { name: "otto", pictureUrl }));

      expect(first().textContent).toBe("O");
      expect(first().querySelector("img")).toBeNull();
      await unmount();
    }
  });

  test("uses ? when the name has no usable character", async () => {
    await mount(createElement(Avatar, { name: "   " }));

    expect(first().textContent).toBe("?");
  });

  test("speaking swaps the border for the accent ring", async () => {
    await mount(createElement(Avatar, { name: "Mira", speaking: true }));

    expectClasses(first(), [
      "border-mic-speaking",
      "text-mic-speaking",
      "ring-2",
      "ring-mic-speaking",
    ]);
    expect(first().classList.contains("border-line")).toBe(false);
    await unmount();

    await mount(createElement(Avatar, { name: "Mira" }));
    expectClasses(first(), ["border-line"]);
    expect(first().classList.contains("ring-2")).toBe(false);
  });

  test("renders the sm, md and lg diameters", async () => {
    for (const [size, marker] of [
      ["sm", "size-8"],
      ["md", "size-9"],
      ["lg", "size-12"],
    ] as const) {
      await mount(createElement(Avatar, { name: "Mira", size }));

      expectClasses(first(), [marker, "rounded-full", "overflow-hidden"]);
      await unmount();
    }
  });
});

describe("EmptyState", () => {
  test("renders the message with a dashed token box", async () => {
    await mount(createElement(EmptyState, { message: "No rooms yet" }));

    const element = first();
    expect(element.textContent).toBe("No rooms yet");
    expectClasses(element, [
      "rounded-2xl",
      "border-dashed",
      "border-line-faint",
      "bg-surface-soft",
      "px-4",
      "py-6",
    ]);
  });

  test("renders the optional title above the message", async () => {
    await mount(
      createElement(EmptyState, { title: "Nothing here", message: "Create the first room" }),
    );

    const paragraphs = Array.from(first().querySelectorAll("p")).map(
      (element) => element.textContent,
    );
    expect(paragraphs).toEqual(["Nothing here", "Create the first room"]);
  });

  test("the action slot renders and fires", async () => {
    let created = 0;
    await mount(
      createElement(EmptyState, {
        message: "No rooms yet",
        action: createElement("button", {
          type: "button",
          onClick: () => {
            created += 1;
          },
        }, "Create room"),
      }),
    );

    const action = first().querySelector("button");
    if (action === null) {
      throw new Error("the action slot must render");
    }
    expect(action.textContent).toBe("Create room");
    await click(action);
    expect(created).toBe(1);
  });

  test("omits the action slot when absent", async () => {
    await mount(createElement(EmptyState, { message: "No rooms yet" }));

    expect(first().querySelector("button")).toBeNull();
  });
});

describe("ResultCard", () => {
  test("defaults to the neutral tone and renders title plus hint", async () => {
    await mount(
      createElement(ResultCard, { title: "Call ended", hint: "The host left." }),
    );

    const element = first();
    expect(element.tagName).toBe("SECTION");
    expectClasses(element, ["rounded-2xl", "border", "p-6", "border-line", "bg-surface-soft"]);
    expect(element.querySelector("h3")?.textContent).toBe("Call ended");
    expect(element.querySelector("p")?.textContent).toBe("The host left.");
  });

  test("renders the info, warning and danger tones", async () => {
    for (const [tone, classes] of [
      ["info", ["border-info-line", "bg-info-wash"]],
      ["warning", ["border-warning-line", "bg-warning-wash"]],
      ["danger", ["border-danger-line", "bg-danger-wash"]],
    ] as const) {
      await mount(createElement(ResultCard, { tone, title: tone }));

      expectClasses(first(), classes);
      await unmount();
    }
  });

  test("retry comes first and back second, and both fire", async () => {
    const calls: string[] = [];
    await mount(
      createElement(ResultCard, {
        tone: "danger",
        title: "Connection lost",
        retry: { label: "Reconnect", onClick: () => calls.push("retry") },
        back: { label: "Back to rooms", onClick: () => calls.push("back") },
      }),
    );

    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.map((element) => element.textContent)).toEqual([
      "Reconnect",
      "Back to rooms",
    ]);
    await click(buttons[0] as HTMLButtonElement);
    await click(buttons[1] as HTMLButtonElement);
    expect(calls).toEqual(["retry", "back"]);
  });

  test("danger switches retry to the filled danger and back to the quiet danger variant", async () => {
    await mount(
      createElement(ResultCard, {
        tone: "danger",
        title: "Failed",
        retry: { label: "Retry", onClick: () => undefined },
        back: { label: "Back", onClick: () => undefined },
      }),
    );

    const [retry, back] = Array.from(container.querySelectorAll("button"));
    if (retry === undefined || back === undefined) {
      throw new Error("both actions must render");
    }
    expectClasses(retry, ["bg-danger", "border-danger", "text-on-accent"]);
    expectClasses(back, ["border-danger-line", "bg-transparent", "text-danger-fg"]);
  });

  test("neutral keeps retry primary and back secondary", async () => {
    await mount(
      createElement(ResultCard, {
        title: "Call ended",
        retry: { label: "Rejoin", onClick: () => undefined },
        back: { label: "Back", onClick: () => undefined },
      }),
    );

    const [retry, back] = Array.from(container.querySelectorAll("button"));
    if (retry === undefined || back === undefined) {
      throw new Error("both actions must render");
    }
    expectClasses(retry, ["bg-accent", "border-accent", "text-on-accent"]);
    expectClasses(back, ["bg-surface-raised", "border-line-strong", "text-primary"]);
  });

  test("renders a single action and no action row without actions", async () => {
    await mount(
      createElement(ResultCard, {
        title: "Done",
        retry: { label: "Retry", onClick: () => undefined },
      }),
    );
    expect(container.querySelectorAll("button")).toHaveLength(1);
    await unmount();

    await mount(createElement(ResultCard, { title: "Done" }));
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(first().querySelector("h3")?.textContent).toBe("Done");
  });
});
