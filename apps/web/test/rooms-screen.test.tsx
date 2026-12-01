import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ROOM_NAME_MAX_LENGTH,
  ROOM_NAME_MIN_LENGTH,
  type MeResponse,
  type RoomSummary,
} from "@mono-talk/shared";
import { ApiRequestError } from "../src/api/client";
import { enMessages } from "../src/i18n/messages/en";
import { ruMessages } from "../src/i18n/messages/ru";
import {
  createRoomsApiMock,
  resetRoomsApi,
  roomsApi as state,
} from "./support/rooms-api";

/**
 * The room list after #2821/#2825 and the primitive adoption of #2851: the whole
 * card is the only entry point, the "Open" chip and the online/member caption
 * are gone, the card carries the right-aligned active/max occupancy (or the
 * localised "no data" when the API reports null) plus a decorative chevron, and
 * the create-room field is a hidden-label `FormField`. The pre-#2851 revision
 * rendered `-/max`, an `aria-label` input and no chevron, so the rebaselined
 * assertions below fail against it.
 */

mock.module("../src/api/rooms", createRoomsApiMock);

type RoomsScreenModule = typeof import("../src/screens/RoomsScreen");
type I18nModule = typeof import("../src/i18n");

let RoomsScreen: RoomsScreenModule["RoomsScreen"];
let I18nProvider: I18nModule["I18nProvider"];

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  // `useEffect` must run synchronously inside `act`.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ RoomsScreen } = await import("../src/screens/RoomsScreen"));
  ({ I18nProvider } = await import("../src/i18n"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const ME: MeResponse = {
  user: {
    id: "user-1",
    email: "rider@example.com",
    name: "Rider",
    pictureUrl: null,
    isAdmin: false,
  },
  session: {
    expiresAt: "2027-01-01T00:00:00.000Z",
    absoluteExpiresAt: "2027-01-02T00:00:00.000Z",
  },
};

function room(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id: "room-1",
    name: "Sunday ride",
    kind: "event",
    ownerUserId: "user-1",
    // activeCount differs from memberCount: the card must show 1/15, not 3/15.
    memberCount: 3,
    activeCount: 1,
    isMember: true,
    closedAt: null,
    ...overrides,
  };
}

let container: HTMLElement;
let root: Root | null;
let navigations: string[];
let logouts: number;

const ADMIN: MeResponse = {
  user: { ...ME.user, isAdmin: true },
  session: ME.session,
};

beforeEach(() => {
  resetRoomsApi();
  state.rooms = [room()];
  navigations = [];
  logouts = 0;
  globalThis.localStorage.setItem("mono-talk.locale", "en");
  container = document.createElement("div");
  document.body.append(container);
  root = null;
});

afterEach(async () => {
  if (root !== null) {
    const mounted = root;
    await act(async () => {
      mounted.unmount();
    });
  }
  container.remove();
});

async function render(me: MeResponse = ME): Promise<void> {
  const element: ReactElement = createElement(
    I18nProvider,
    null,
    createElement(RoomsScreen, {
      me,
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

function card(roomId: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    `[data-testid="room-${roomId}"]`,
  );
}

/** The right-aligned occupancy span inside a room card. */
function activeCount(roomId: string): string | null {
  return (
    card(roomId)?.querySelector(`[data-testid="room-${roomId}-active"]`)
      ?.textContent ?? null
  );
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

describe("RoomsScreen card entry", () => {
  test("clicking the room card navigates to that room", async () => {
    await render();

    const entry = card("room-1");
    expect(entry).not.toBeNull();
    await click(entry as HTMLButtonElement);

    expect(navigations).toEqual(["/rooms/room-1"]);
  });

  test("clicking the room name inside the card is a card click", async () => {
    await render();

    const name = card("room-1")?.querySelector("span");
    expect(name).not.toBeNull();
    await click(name as HTMLSpanElement);

    expect(navigations).toEqual(["/rooms/room-1"]);
  });

  test("the card shows the room name and the right-aligned active/max", async () => {
    await render();

    const entry = card("room-1");
    expect(entry?.textContent).toBe("Sunday ride1/15");
    // The name stays in its own truncating span; the count is a separate,
    // right-aligned span fed by RoomSummary.activeCount.
    const name = entry?.querySelectorAll("span")[0];
    expect(name?.textContent).toBe("Sunday ride");
    expect(activeCount("room-1")).toBe("1/15");
    // No "Open" chip and no member/online caption any more.
    expect(entry?.textContent).not.toContain("Open");
    expect(entry?.textContent).not.toContain("online");
    expect(entry?.textContent).not.toContain("rider");
    // The card itself is the only control: no nested button or link.
    expect(entry?.querySelectorAll("button, a")).toHaveLength(0);
  });

  test("a zero active count renders 0, not the '-' fallback", async () => {
    state.rooms = [room({ activeCount: 0 })];
    await render();

    expect(activeCount("room-1")).toBe("0/15");
  });

  test("a null active count renders the localised empty count, not a bare hyphen", async () => {
    state.rooms = [room({ activeCount: null })];
    await render();

    expect(activeCount("room-1")).toBe("no data");
    expect(card("room-1")?.textContent).toBe("Sunday rideno data");
    // No bare "-" placeholder survives anywhere in the card.
    expect(activeCount("room-1")).not.toContain("-");
  });

  test("the Russian null count reads «нет данных»", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    state.rooms = [room({ activeCount: null })];
    await render();

    expect(activeCount("room-1")).toBe("нет данных");
    expect(card("room-1")?.textContent).toBe("Sunday ride" + "нет данных");
  });

  test("the entry chevron is decorative and adds no card text", async () => {
    await render();

    const entry = card("room-1");
    const chevron = entry?.querySelector("svg");
    expect(chevron).not.toBeNull();
    // Screen readers must read name + count only, so the affordance carries no
    // text and no accessible name of its own.
    expect(chevron?.getAttribute("aria-hidden")).toBe("true");
    expect(chevron?.querySelector("title")).toBeNull();
    expect(entry?.textContent).toBe("Sunday ride1/15");
  });

  test("the Russian card carries neither Открыть nor the online caption", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();

    const entry = card("room-1");
    expect(entry?.textContent).toBe("Sunday ride1/15");
    expect(entry?.textContent).not.toContain("Открыть");
    expect(entry?.textContent).not.toContain("в эфире");
    expect(entry?.textContent).not.toContain("участник");
    await click(entry as HTMLButtonElement);
    expect(navigations).toEqual(["/rooms/room-1"]);
  });

  test("a card for each room navigates to its own id", async () => {
    state.rooms = [
      room({ id: "room-a", name: "Alpha", activeCount: 2 }),
      room({ id: "room-b", name: "Bravo", activeCount: null }),
    ];
    await render();

    await click(card("room-b") as HTMLButtonElement);

    expect(navigations).toEqual(["/rooms/room-b"]);
    expect(card("room-a")?.textContent).toBe("Alpha2/15");
    expect(card("room-b")?.textContent).toBe("Bravono data");
  });

  test("the profile trigger still sits in the header of the list", async () => {
    await render();

    expect(container.querySelector('[data-testid="profile-button"]')).not.toBeNull();
    expect(logouts).toBe(0);
  });
});

describe("RoomsScreen load error (#2842)", () => {
  function errorButton(label: string): HTMLButtonElement | null {
    return (
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === label,
      ) ?? null
    );
  }

  test("a 401 from the room lookup offers a fresh sign-in instead of Retry", async () => {
    state.error = new ApiRequestError("unauthenticated", 401, null);
    await render();

    expect(container.textContent).toContain("Could not load the rooms.");
    expect(container.textContent).toContain(
      "Your session ended. Sign in again.",
    );

    const relogin = container.querySelector<HTMLButtonElement>(
      '[data-testid="rooms-relogin"]',
    );
    expect(relogin).not.toBeNull();
    expect(relogin?.textContent).toBe("Back to sign in");
    // Retrying the same rejected cookie cannot help.
    expect(errorButton("Retry")).toBeNull();
    expect(state.fetchCalls).toBe(1);

    await click(relogin as HTMLButtonElement);
    expect(logouts).toBe(1);
  });

  test("a 403 from the room lookup also takes the re-login path", async () => {
    state.error = new ApiRequestError("not allowed", 403, "NOT_ALLOWED");
    await render();

    expect(container.textContent).toContain(
      "Your session ended. Sign in again.",
    );
    expect(
      container.querySelector('[data-testid="rooms-relogin"]'),
    ).not.toBeNull();
    expect(errorButton("Retry")).toBeNull();
    expect(logouts).toBe(0);
  });

  test("a non-auth failure keeps the Retry button and reloads the list", async () => {
    state.error = new Error("network down");
    await render();

    expect(container.textContent).toContain("Could not load the rooms.");
    expect(
      container.querySelector('[data-testid="rooms-relogin"]'),
    ).toBeNull();
    const retry = errorButton("Retry");
    expect(retry).not.toBeNull();
    expect(state.fetchCalls).toBe(1);

    state.error = null;
    state.rooms = [room()];
    await click(retry as HTMLButtonElement);

    expect(state.fetchCalls).toBe(2);
    expect(card("room-1")).not.toBeNull();
    expect(container.textContent).not.toContain("Could not load the rooms.");
  });
});

describe("RoomsScreen heading (#2851)", () => {
  test("one page title, not the app title plus a duplicate section title", async () => {
    await render();

    const headings = [...container.querySelectorAll("h1, h2, h3")];
    expect(headings.map((heading) => heading.tagName)).toEqual(["H1", "H2"]);
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Rooms",
      "Create a room",
    ]);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  test("the single title is localised", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();

    const headings = [...container.querySelectorAll("h1, h2, h3")];
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Комнаты",
      "Создать комнату",
    ]);
  });
});

describe("RoomsScreen create-room form (#2828, hidden-label FormField since #2851)", () => {
  /** The one input and its associated label of the create-room form. */
  function field(): {
    form: HTMLFormElement | null;
    input: HTMLInputElement | null;
    label: HTMLLabelElement | null;
  } {
    const form = container.querySelector<HTMLFormElement>("form");
    const input = form?.querySelector<HTMLInputElement>('input[type="text"]') ?? null;
    const label =
      input === null
        ? null
        : (form?.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`) ??
          null);
    return { form, input, label };
  }

  test("the label is screen-reader only and still names the input", async () => {
    await render();

    const { form, input, label } = field();
    expect(form).not.toBeNull();
    expect(input).not.toBeNull();

    // One label, associated with the input instead of a duplicated aria-label...
    expect(form?.querySelectorAll("label")).toHaveLength(1);
    expect(label?.textContent).toBe("Room name");
    expect(label?.className).toContain("sr-only");
    expect(input?.getAttribute("aria-label")).toBeNull();
    // ...so nothing renders the label as visible copy above the field.
    expect(label?.className).not.toContain("text-muted");
    expect(input?.getAttribute("placeholder")).toBe("Sunday ride");
    expect(input?.hasAttribute("required")).toBe(true);
  });

  test("the Russian label stays hidden but reads «Название комнаты»", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();

    const { input, label } = field();
    expect(label?.textContent).toBe("Название комнаты");
    expect(label?.className).toContain("sr-only");
    expect(input?.getAttribute("aria-label")).toBeNull();
    expect(input?.getAttribute("placeholder")).toBe("Воскресная покатушка");
  });
});

describe("RoomsScreen random room name", () => {
  function randomButton(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(
      '[data-testid="room-create-random"]',
    );
  }

  function createInput(): HTMLInputElement | null {
    return container.querySelector<HTMLInputElement>(
      '[data-testid="room-create-input"]',
    );
  }

  test("the random control sits inside the name field", async () => {
    await render();

    const button = randomButton();
    const input = createInput();
    expect(button).not.toBeNull();
    expect(input).not.toBeNull();
    expect(button?.getAttribute("aria-label")).toBe("Random room name");
    expect(button?.getAttribute("type")).toBe("button");
    expect(input?.parentElement?.className).toContain("relative");
    expect(input?.parentElement?.contains(button ?? null)).toBe(true);
  });

  test("clicking it fills the field with one of the localised ideas", async () => {
    await render();

    await click(randomButton() as HTMLButtonElement);

    const value = createInput()?.value ?? "";
    expect(enMessages.roomNameIdeas.split("|")).toContain(value);
    expect(state.createCalls).toEqual([]);
    expect(navigations).toEqual([]);
  });

  test("the Russian locale draws a Russian idea", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();

    const button = randomButton();
    expect(button?.getAttribute("aria-label")).toBe(
      "Случайное название комнаты",
    );
    await click(button as HTMLButtonElement);

    const value = createInput()?.value ?? "";
    expect(ruMessages.roomNameIdeas.split("|")).toContain(value);
  });
});

function setNative(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis.HTMLInputElement.prototype,
    "value",
  );
  const setter = descriptor?.set;
  if (setter === undefined) {
    throw new Error("HTMLInputElement.value has no setter");
  }
  setter.call(input, value);
}

function renameTrigger(roomId: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    `[data-testid="room-${roomId}-rename"]`,
  );
}

function renameInput(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(
    '[data-testid="room-rename-input"]',
  );
}

async function openRename(roomId: string): Promise<HTMLInputElement> {
  await click(renameTrigger(roomId) as HTMLButtonElement);
  const input = renameInput();
  if (input === null) {
    throw new Error("the rename dialog must open");
  }
  return input;
}

async function submitRename(
  input: HTMLInputElement,
  name: string,
): Promise<void> {
  setNative(input, name);
  for (const type of ["focusin", "input", "change"] as const) {
    await act(async () => {
      input.dispatchEvent(
        new globalThis.window.Event(type, {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }
  await act(async () => {
    input.dispatchEvent(
      new globalThis.window.KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        key: "ArrowRight",
      }),
    );
  });
  const form = input.closest("form");
  await act(async () => {
    form?.dispatchEvent(
      new globalThis.window.Event("submit", {
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

function renderedRoomIds(): string[] {
  return [
    ...container.querySelectorAll('[data-testid$="-active"]'),
  ].map((element) =>
    (element.getAttribute("data-testid") ?? "").slice(
      "room-".length,
      -"-active".length,
    ),
  );
}

describe("RoomsScreen main room", () => {
  test("the main badge marks only the main room", async () => {
    state.rooms = [
      room({ id: "main-1", name: "Stand", kind: "main" }),
      room({ id: "event-1", name: "Sunday ride" }),
    ];
    await render();

    const badge = container.querySelector('[data-testid="room-main-1-main"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("Main");
    expect(container.querySelector('[data-testid="room-event-1-main"]')).toBeNull();
    expect(card("event-1")?.textContent).not.toContain("Main");
  });

  test("the Russian badge reads «Главная»", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    state.rooms = [room({ id: "main-1", name: "Stand", kind: "main" })];
    await render();

    expect(
      container.querySelector('[data-testid="room-main-1-main"]')?.textContent,
    ).toBe("Главная");
  });

  test("renders the payload order as received, without re-sorting", async () => {
    state.rooms = [
      room({ id: "zulu", name: "Zulu" }),
      room({ id: "main-1", name: "Stand", kind: "main" }),
      room({ id: "alpha", name: "Alpha" }),
    ];
    await render();

    expect(renderedRoomIds()).toEqual(["zulu", "main-1", "alpha"]);
  });

  test("only an admin sees a rename control, and only on the main room", async () => {
    state.rooms = [
      room({ id: "main-1", name: "Stand", kind: "main" }),
      room({ id: "event-1", name: "Sunday ride" }),
    ];
    await render();

    expect(renameTrigger("main-1")).toBeNull();
    expect(renameTrigger("event-1")).toBeNull();

    if (root !== null) {
      const mounted = root;
      await act(async () => {
        mounted.unmount();
      });
    }
    await render(ADMIN);

    expect(renameTrigger("main-1")).not.toBeNull();
    expect(renameTrigger("event-1")).toBeNull();
  });

  test("renaming the main room targets the row id and replaces it in place", async () => {
    const main = room({
      id: "room/1 main",
      name: "Stand",
      kind: "main",
      activeCount: 4,
    });
    state.rooms = [main, room({ id: "event-1", name: "Sunday ride" })];
    state.renameResult = { ...main, name: "Night ride" };
    await render(ADMIN);

    const input = await openRename("room/1 main");
    expect(input.value).toBe("Stand");
    await submitRename(input, "Night ride");

    expect(state.renameCalls).toEqual([
      { roomId: "room/1 main", name: "Night ride" },
    ]);
    expect(card("room/1 main")?.textContent).toContain("Night ride");
    expect(card("room/1 main")?.textContent).not.toContain("Stand");
    expect(card("event-1")?.textContent).toContain("Sunday ride");
    expect(renderedRoomIds()).toEqual(["room/1 main", "event-1"]);
    expect(state.fetchCalls).toBe(1);
    expect(container.querySelector('[data-testid="room-rename-dialog"]')).toBeNull();
  });

  test("the rename field carries the shared name bounds", async () => {
    state.rooms = [room({ id: "main-1", name: "Stand", kind: "main" })];
    await render(ADMIN);

    const input = await openRename("main-1");
    expect(input.getAttribute("minlength")).toBe(String(ROOM_NAME_MIN_LENGTH));
    expect(input.getAttribute("maxlength")).toBe(String(ROOM_NAME_MAX_LENGTH));
    expect(input.hasAttribute("required")).toBe(true);
  });

  test("a whitespace-only rename is refused by the screen", async () => {
    state.rooms = [room({ id: "main-1", name: "Stand", kind: "main" })];
    await render(ADMIN);

    const input = await openRename("main-1");
    await submitRename(input, "   ");

    expect(state.renameCalls).toEqual([]);
    expect(container.querySelector('[data-testid="room-rename-dialog"]')).not.toBeNull();
  });

  test("a failed rename keeps the dialog open with the mapped error", async () => {
    state.rooms = [room({ id: "main-1", name: "Stand", kind: "main" })];
    state.renameError = new ApiRequestError("forbidden", 403, "FORBIDDEN");
    await render(ADMIN);

    const input = await openRename("main-1");
    await submitRename(input, "Night ride");

    expect(state.renameCalls).toEqual([
      { roomId: "main-1", name: "Night ride" },
    ]);
    expect(container.querySelector('[data-testid="room-rename-dialog"]')).not.toBeNull();
    expect(container.textContent).toContain("You are not allowed to do that.");
    expect(card("main-1")?.textContent).toContain("Stand");
  });
});
