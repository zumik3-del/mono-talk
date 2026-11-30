import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MeResponse, RoomSummary } from "@mono-talk/shared";

/**
 * The room list after #2821: the whole card is the only entry point, and the
 * "Open" chip plus the online/member caption are gone. The pre-fix revision
 * rendered both inside the card, so these tests fail against it.
 */

/** Mutable per-test answer for the mocked `/rooms` client module. */
const state: { rooms: RoomSummary[] } = { rooms: [] };

mock.module("../src/api/rooms", () => ({
  fetchRooms: (): Promise<RoomSummary[]> => Promise.resolve(state.rooms),
  createRoom: (): Promise<never> =>
    Promise.reject(new Error("createRoom must not be called")),
  fetchRoom: (): Promise<never> =>
    Promise.reject(new Error("fetchRoom must not be called")),
  joinRoom: (): Promise<never> =>
    Promise.reject(new Error("joinRoom must not be called")),
  leaveRoom: (): Promise<never> =>
    Promise.reject(new Error("leaveRoom must not be called")),
}));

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
    ownerUserId: "user-1",
    // Non-zero counts: the pre-fix card rendered both as a caption.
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

beforeEach(() => {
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

async function render(): Promise<void> {
  const element: ReactElement = createElement(
    I18nProvider,
    null,
    createElement(RoomsScreen, {
      me: ME,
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

  test("the card renders the room name only, without an Open chip or counts", async () => {
    await render();

    const entry = card("room-1");
    expect(entry?.textContent).toBe("Sunday ride");
    expect(entry?.textContent).not.toContain("Open");
    expect(entry?.textContent).not.toContain("online");
    expect(entry?.textContent).not.toContain("rider");
    // The card itself is the only control: no nested button or link.
    expect(entry?.querySelectorAll("button, a")).toHaveLength(0);
  });

  test("the Russian card carries neither Открыть nor the online caption", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();

    const entry = card("room-1");
    expect(entry?.textContent).toBe("Sunday ride");
    expect(entry?.textContent).not.toContain("Открыть");
    expect(entry?.textContent).not.toContain("в эфире");
    expect(entry?.textContent).not.toContain("участник");
    await click(entry as HTMLButtonElement);
    expect(navigations).toEqual(["/rooms/room-1"]);
  });

  test("a card for each room navigates to its own id", async () => {
    state.rooms = [
      room({ id: "room-a", name: "Alpha" }),
      room({ id: "room-b", name: "Bravo", activeCount: null }),
    ];
    await render();

    await click(card("room-b") as HTMLButtonElement);

    expect(navigations).toEqual(["/rooms/room-b"]);
    expect(card("room-a")?.textContent).toBe("Alpha");
    expect(card("room-b")?.textContent).toBe("Bravo");
  });

  test("the profile trigger still sits in the header of the list", async () => {
    await render();

    expect(container.querySelector('[data-testid="profile-button"]')).not.toBeNull();
    expect(logouts).toBe(0);
  });
});
