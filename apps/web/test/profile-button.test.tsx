import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import type { MeResponse } from "@mono-talk/shared";

/**
 * Signed-in identity control after #2821: the header trigger opens a dialog
 * with the rider's name, email, role badge, language switch, admin entry and
 * logout. The pre-fix revision had no profile dialog at all.
 */

type ProfileButtonModule = typeof import("../src/components/ProfileButton");
type I18nModule = typeof import("../src/i18n");

let ProfileButton: ProfileButtonModule["ProfileButton"];
let I18nProvider: I18nModule["I18nProvider"];
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  // `useEffect` must run synchronously inside `act`.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  // Imported only after the DOM exists: react-dom decides once at module load
  // whether native `input` events are supported, and the range slider's
  // onChange depends on that decision.
  ({ createRoot } = await import("react-dom/client"));
  ({ ProfileButton } = await import("../src/components/ProfileButton"));
  ({ I18nProvider } = await import("../src/i18n"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

function me(isAdmin: boolean): MeResponse {
  return {
    user: {
      id: "user-1",
      email: "rider@example.com",
      name: "Mira Rider",
      pictureUrl: null,
      isAdmin,
    },
    session: {
      expiresAt: "2027-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2027-01-02T00:00:00.000Z",
    },
  };
}

const ADMIN = me(true);
const RIDER = me(false);

/** A rider whose identity would overflow the dialog if nothing truncated it. */
function longRider(): MeResponse {
  const who = me(false);
  return {
    ...who,
    user: {
      ...who.user,
      name: "Maximiliana Wolfeschlegelsteinhausenbergerdorff the Third",
      email:
        "maximiliana.wolfeschlegelsteinhausenbergerdorff@example-very-long-domain.test",
    },
  };
}

let container: HTMLElement;
let root: Root | null;
let navigations: string[];
let logouts: number;

beforeEach(() => {
  navigations = [];
  logouts = 0;
  globalThis.localStorage.setItem("mono-talk.locale", "en");
  // Device settings from #2830 must not leak between tests.
  globalThis.localStorage.removeItem("mono-talk.joinMuted");
  globalThis.localStorage.removeItem("mono-talk.micSensitivity");
  container = document.createElement("div");
  document.body.append(container);
  root = null;
});

afterEach(async () => {
  await unmount();
  container.remove();
});

async function unmount(): Promise<void> {
  if (root !== null) {
    const mounted = root;
    root = null;
    await act(async () => {
      mounted.unmount();
    });
  }
}

async function render(who: MeResponse): Promise<void> {
  const element: ReactElement = createElement(
    I18nProvider,
    null,
    createElement(ProfileButton, {
      me: who,
      onLogout: () => {
        logouts += 1;
      },
      onNavigate: (path: string) => {
        navigations.push(path);
      },
    }),
  );
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
}

async function dispatch(target: EventTarget, event: Event): Promise<void> {
  await act(async () => {
    target.dispatchEvent(event);
  });
}

async function click(target: Element): Promise<void> {
  await dispatch(
    target,
    new globalThis.window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    }),
  );
}

async function pressEscape(): Promise<void> {
  await dispatch(
    document,
    new globalThis.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
}

function trigger(): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(
    '[data-testid="profile-button"]',
  );
  if (element === null) {
    throw new Error("the profile trigger must be rendered");
  }
  return element;
}

function dialog(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="dialog"]');
}

function backdrop(): HTMLElement {
  const panel = dialog();
  const element = panel?.parentElement ?? null;
  if (element === null) {
    throw new Error("the dialog backdrop must be rendered");
  }
  return element;
}

async function open(who: MeResponse): Promise<void> {
  await render(who);
  await click(trigger());
}

function buttonByText(label: string): HTMLButtonElement {
  const panel = dialog();
  const button = Array.from(panel?.querySelectorAll("button") ?? []).find(
    (element) => element.textContent === label,
  );
  if (button === undefined) {
    throw new Error(`no dialog button labelled ${label}`);
  }
  return button as HTMLButtonElement;
}

function badges(): string[] {
  return Array.from(dialog()?.querySelectorAll("span") ?? []).map(
    (element) => element.textContent ?? "",
  );
}

describe("ProfileButton trigger and dialog", () => {
  test("the trigger opens the dialog and moves focus into it", async () => {
    await render(RIDER);

    expect(trigger().getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    // The avatar initial is part of the trigger; the name follows it.
    expect(trigger().textContent).toContain("Mira Rider");
    expect(dialog()).toBeNull();

    await click(trigger());

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(dialog()).not.toBeNull();
    expect(dialog()?.getAttribute("aria-modal")).toBe("true");
    expect(dialog()?.textContent).toContain("Mira Rider");
    expect(dialog()?.textContent).toContain("rider@example.com");
    expect(document.activeElement).not.toBeNull();
    expect(dialog()?.contains(document.activeElement)).toBe(true);
  });

  test("an admin sees the Admin badge and a rider sees Rider", async () => {
    await open(ADMIN);
    expect(badges().filter((text) => text === "Admin")).toHaveLength(1);
    expect(badges()).not.toContain("Rider");
    await unmount();

    await open(RIDER);
    expect(badges().filter((text) => text === "Rider")).toHaveLength(1);
    expect(badges()).not.toContain("Admin");
  });

  test("the admin entry appears only for an admin", async () => {
    await open(RIDER);
    expect(
      Array.from(dialog()?.querySelectorAll("button") ?? []).map(
        (element) => element.textContent,
      ),
    ).not.toContain("Admin");
    await unmount();

    await open(ADMIN);
    expect(buttonByText("Admin")).toBeDefined();
    expect(navigations).toEqual([]);
  });
});

/** The name/email/role row inside the profile dialog. */
function identityRow(name: string): HTMLElement {
  const nameParagraph = Array.from(dialog()?.querySelectorAll("p") ?? []).find(
    (element) => element.textContent === name,
  );
  if (nameParagraph === undefined) {
    throw new Error(`the dialog does not render ${name}`);
  }
  const row = nameParagraph.parentElement?.parentElement;
  if (row === null || row === undefined) {
    throw new Error("the identity row must wrap the name/email block");
  }
  return row;
}

function roleBadge(row: HTMLElement, text: string): HTMLSpanElement {
  const badge = Array.from(row.querySelectorAll("span")).find(
    (element) => element.textContent === text,
  );
  if (badge === undefined) {
    throw new Error(`the identity row has no ${text} badge`);
  }
  return badge as HTMLSpanElement;
}

describe("ProfileDialog role badge layout (#2828)", () => {
  test("the role badge is the rightmost element of the identity row", async () => {
    await open(RIDER);

    const row = identityRow("Mira Rider");
    const badge = roleBadge(row, "Rider");

    // The badge lives inside the same row as the avatar, name and email, not
    // in its own block below them.
    expect(badge.parentElement).toBe(row);
    expect(row.textContent).toContain("rider@example.com");
    expect(row.querySelectorAll("span")).toHaveLength(2);
    // Rightmost: it is the last element child of that row.
    expect(row.lastElementChild).toBe(badge);
    expect(badge.className).toContain("ml-auto");
    expect(badge.className).toContain("shrink-0");
    // The text block yields width to the badge instead of pushing it out.
    const textBlock = badge.previousElementSibling as HTMLElement;
    expect(textBlock.className).toContain("min-w-0");
    expect(textBlock.className).toContain("flex-1");
    expect(textBlock.textContent).toContain("Mira Rider");
    expect(
      Array.from(textBlock.querySelectorAll("p")).every((element) =>
        element.className.includes("truncate"),
      ),
    ).toBe(true);
  });

  test("a long name and email keep the badge inside the panel", async () => {
    const who = longRider();
    await open(who);

    const row = identityRow(who.user.name);
    const badge = roleBadge(row, "Rider");

    // The badge is still the row's last child, still in the dialog, and the
    // name/email block still truncates rather than widening the panel.
    expect(row.lastElementChild).toBe(badge);
    expect(row.contains(badge)).toBe(true);
    expect(dialog()?.contains(badge)).toBe(true);
    expect(badge.className).toContain("shrink-0");
    const textBlock = badge.previousElementSibling as HTMLElement;
    expect(textBlock.className).toContain("min-w-0");
    expect(textBlock.className).toContain("flex-1");
    expect(textBlock.textContent).toContain(who.user.email);
    expect(
      Array.from(textBlock.querySelectorAll("p")).every((element) =>
        element.className.includes("truncate"),
      ),
    ).toBe(true);
  });
});

describe("ProfileButton language switch", () => {
  test("switching to RU changes the locale and persists it", async () => {
    await open(RIDER);
    expect(document.documentElement.lang).toBe("en");
    expect(badges()).toContain("Rider");

    const ruButton = dialog()?.querySelector<HTMLButtonElement>(
      '[aria-label="Switch language to RU"]',
    );
    expect(ruButton).not.toBeNull();
    await click(ruButton as HTMLButtonElement);

    expect(globalThis.localStorage.getItem("mono-talk.locale")).toBe("ru");
    expect(document.documentElement.lang).toBe("ru");
    expect(ruButton?.getAttribute("aria-pressed")).toBe("true");
    expect(
      dialog()
        ?.querySelector('[aria-label="Переключить язык на EN"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(badges()).toContain("Участник");
    // The dialog stayed open across the switch.
    expect(dialog()).not.toBeNull();

    // A freshly mounted provider reads the stored locale back.
    await unmount();
    await open(RIDER);
    expect(document.documentElement.lang).toBe("ru");
    expect(badges()).toContain("Участник");
  });

  test("switching back to EN changes the locale and persists it", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await open(ADMIN);
    expect(document.documentElement.lang).toBe("ru");
    expect(badges()).toContain("Администратор");

    const enButton = dialog()?.querySelector<HTMLButtonElement>(
      '[aria-label="Переключить язык на EN"]',
    );
    expect(enButton).not.toBeNull();
    await click(enButton as HTMLButtonElement);

    expect(globalThis.localStorage.getItem("mono-talk.locale")).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(badges()).toContain("Admin");
  });
});

describe("ProfileButton entries and dismissal", () => {
  test("the admin entry navigates to /admin and closes the dialog", async () => {
    await open(ADMIN);

    await click(buttonByText("Admin"));

    expect(navigations).toEqual(["/admin"]);
    expect(dialog()).toBeNull();
  });

  test("Logout calls onLogout once and closes the dialog", async () => {
    await open(RIDER);

    await click(buttonByText("Log out"));

    expect(logouts).toBe(1);
    expect(navigations).toEqual([]);
    expect(dialog()).toBeNull();
  });

  test("Escape closes the dialog and returns focus to the trigger", async () => {
    await open(RIDER);

    await pressEscape();

    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  test("a backdrop click closes the dialog and returns focus to the trigger", async () => {
    await open(RIDER);

    await click(backdrop());

    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  test("a click inside the dialog does not close it", async () => {
    await open(RIDER);

    await click(dialog() as HTMLElement);

    expect(dialog()).not.toBeNull();
    expect(document.activeElement).not.toBe(trigger());
  });
});

/** Device settings from #2830: join-muted switch and sensitivity slider. */
describe("ProfileButton device settings", () => {
  const JOIN_MUTED_KEY = "mono-talk.joinMuted";
  const SENSITIVITY_KEY = "mono-talk.micSensitivity";
  const DOCUMENT_POSITION_FOLLOWING = 4;

  function joinMutedSwitch(): HTMLInputElement {
    const element = dialog()?.querySelector<HTMLInputElement>(
      '[data-testid="profile-join-muted"]',
    );
    if (element === null || element === undefined) {
      throw new Error("the join-muted switch must be rendered");
    }
    return element;
  }

  function sensitivitySlider(): HTMLInputElement {
    const element = dialog()?.querySelector<HTMLInputElement>(
      '[data-testid="profile-mic-sensitivity"]',
    );
    if (element === null || element === undefined) {
      throw new Error("the sensitivity slider must be rendered");
    }
    return element;
  }

  function languageButton(): HTMLButtonElement {
    const element = dialog()?.querySelector<HTMLButtonElement>(
      '[aria-label="Switch language to RU"]',
    );
    if (element === null || element === undefined) {
      throw new Error("the language switch must be rendered");
    }
    return element;
  }

  /**
   * Writes through the prototype setter, bypassing React's value tracker.
   * A direct `input.checked = ...` is recorded by the tracker, so the click
   * event that follows looks unchanged and React skips onChange.
   */
  function setNative(
    input: HTMLInputElement,
    property: "checked" | "value",
    value: boolean | string,
  ): void {
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis.HTMLInputElement.prototype,
      property,
    );
    const setter = descriptor?.set;
    if (setter === undefined) {
      throw new Error(`HTMLInputElement.${property} has no setter`);
    }
    setter.call(input, value);
  }

  async function setChecked(
    input: HTMLInputElement,
    checked: boolean,
  ): Promise<void> {
    setNative(input, "checked", checked);
    // React's onChange for a checkbox arrives as an input/change event; a
    // click is included for parity with a real pointer interaction.
    for (const type of ["input", "change", "click"]) {
      await dispatch(
        input,
        new globalThis.window.Event(type, {
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }

  async function setRange(input: HTMLInputElement, value: number): Promise<void> {
    setNative(input, "value", String(value));
    // react-dom picks its event path once at module load: with a DOM present it
    // listens to native `input`, otherwise to the legacy propertychange
    // polyfill driven by focusin + keyup. Dispatch both evolutions so the test
    // works whichever module instance the suite shares.
    await dispatch(
      input,
      new globalThis.window.Event("focusin", {
        bubbles: true,
        cancelable: true,
      }),
    );
    for (const type of ["input", "change"]) {
      await dispatch(
        input,
        new globalThis.window.Event(type, {
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    await dispatch(
      input,
      new globalThis.window.KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        key: "ArrowRight",
      }),
    );
  }

  test("the switch and slider render below the language row", async () => {
    await open(RIDER);

    expect(dialog()?.textContent).toContain("Join with the microphone muted");
    expect(dialog()?.textContent).toContain("Microphone sensitivity");

    const language = languageButton();
    expect(
      language.compareDocumentPosition(joinMutedSwitch()) &
        DOCUMENT_POSITION_FOLLOWING,
    ).toBe(DOCUMENT_POSITION_FOLLOWING);
    expect(
      joinMutedSwitch().compareDocumentPosition(sensitivitySlider()) &
        DOCUMENT_POSITION_FOLLOWING,
    ).toBe(DOCUMENT_POSITION_FOLLOWING);
  });

  test("the dialog renders the stored values on open", async () => {
    globalThis.localStorage.setItem(JOIN_MUTED_KEY, "true");
    globalThis.localStorage.setItem(SENSITIVITY_KEY, "4");

    await open(RIDER);

    expect(joinMutedSwitch().checked).toBe(true);
    const slider = sensitivitySlider();
    expect(slider.value).toBe("4");
    expect(slider.getAttribute("min")).toBe("0");
    expect(slider.getAttribute("max")).toBe("4");
    expect(slider.getAttribute("step")).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("Level 5 of 5");
  });

  test("the defaults render as unmuted at level 2 of 5", async () => {
    await open(RIDER);

    expect(joinMutedSwitch().checked).toBe(false);
    expect(sensitivitySlider().value).toBe("2");
    expect(sensitivitySlider().getAttribute("aria-valuetext")).toBe(
      "Level 3 of 5",
    );
  });

  test("changing the switch persists immediately and stays open", async () => {
    await open(RIDER);

    await setChecked(joinMutedSwitch(), true);

    expect(globalThis.localStorage.getItem(JOIN_MUTED_KEY)).toBe("true");
    expect(joinMutedSwitch().checked).toBe(true);
    expect(dialog()).not.toBeNull();

    await setChecked(joinMutedSwitch(), false);

    expect(globalThis.localStorage.getItem(JOIN_MUTED_KEY)).toBe("false");
  });

  test("moving the slider persists the level and updates aria-valuetext", async () => {
    await open(RIDER);

    const slider = sensitivitySlider();
    await setRange(slider, 4);

    expect(globalThis.localStorage.getItem(SENSITIVITY_KEY)).toBe("4");
    expect(slider.value).toBe("4");
    expect(slider.getAttribute("aria-valuetext")).toBe("Level 5 of 5");
    expect(dialog()).not.toBeNull();

    await setRange(slider, 0);

    expect(globalThis.localStorage.getItem(SENSITIVITY_KEY)).toBe("0");
    expect(slider.getAttribute("aria-valuetext")).toBe("Level 1 of 5");
  });

  test("a reopened dialog shows the values written in the previous session", async () => {
    await open(RIDER);
    await setChecked(joinMutedSwitch(), true);
    await setRange(sensitivitySlider(), 3);
    await pressEscape();
    expect(dialog()).toBeNull();

    await click(trigger());

    expect(joinMutedSwitch().checked).toBe(true);
    expect(sensitivitySlider().value).toBe("3");
    expect(sensitivitySlider().getAttribute("aria-valuetext")).toBe(
      "Level 4 of 5",
    );
  });
});

