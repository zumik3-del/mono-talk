import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, StrictMode, useEffect, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Room, RoomEvent } from "livekit-client";
import type { JoinResponse, MeResponse } from "@mono-talk/shared";
import type { CallSession } from "../src/livekit/session";
import { createRoomsApiMock, resetRoomsApi, roomsApi } from "./support/rooms-api";

/**
 * The call screen after #2825: tapping a room card navigates and the call
 * starts on mount — no prejoin screen, no join button, no second gesture. The
 * room name comes from the join response, not from a prejoin room fetch.
 *
 * The real `CallSession` runs (so the snapshot contract is exercised); only the
 * wire is stubbed: the `/rooms/:id/join` client, `Room.connect` and the mic
 * publish. No module under `src/livekit` is mocked, so the real-session suites
 * that run after this file keep their implementation.
 */

Bun.plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onResolve({ filter: /\?worker&url$/ }, (args) => ({
      path: args.path,
      namespace: "vite-worker-url",
    }));
    build.onLoad({ filter: /.*/, namespace: "vite-worker-url" }, () => ({
      contents: 'export default "/fake-vad-worklet.js";',
      loader: "js",
    }));
  },
});

/** Set to hold the leave teardown, so the in-flight guard is observable. */
let leaveGate: Promise<void> | null = null;

function joinResponse(): JoinResponse {
  return {
    token: "e2e-token",
    url: "wss://livekit.invalid",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    room: {
      id: "room-1",
      name: "Sunday ride",
      kind: "event",
      ownerUserId: "user-1",
      memberCount: 3,
      activeCount: 1,
      isMember: true,
      closedAt: null,
    },
    participants: [],
  };
}

mock.module("../src/api/rooms", createRoomsApiMock);

type RoomScreenModule = typeof import("../src/screens/RoomScreen");
type I18nModule = typeof import("../src/i18n");
type SessionModule = typeof import("../src/livekit/session");

let RoomScreen: RoomScreenModule["RoomScreen"];
let I18nProvider: I18nModule["I18nProvider"];
let CallSessionClass: SessionModule["CallSession"];

/** Every session the screen constructed, in `join()` order. */
const sessions: CallSession[] = [];
let disposeCalls = 0;
let leaveCalls = 0;

type Restore = () => void;
const restores: Restore[] = [];

/** Replaces a method on the class prototype and queues its restoration. */
function patchPrototype(
  ctor: { prototype: object },
  name: string,
  replacement: null | ((this: CallSession, ...args: never[]) => unknown),
): void {
  const record = ctor.prototype as unknown as Record<string, unknown>;
  const original = record[name];
  record[name] = replacement;
  restores.push(() => {
    record[name] = original;
  });
}

/**
 * livekit-client's `Room` defines `connect`/`startAudio` as instance fields, so
 * the wire is stubbed per session: this runs from the `join()` wrapper below,
 * before the real `join()` touches the network.
 */
function stubWire(room: Room): void {
  const record = room as unknown as Record<string, unknown>;
  record.connect = async () => undefined;
  record.disconnect = async () => undefined;
  record.startAudio = async () => true;
  record.dispose = async () => undefined;
}

let registered = false;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms/room-1" });
  registered = true;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;

  ({ RoomScreen } = await import("../src/screens/RoomScreen"));
  ({ I18nProvider } = await import("../src/i18n"));
  ({ CallSession: CallSessionClass } = await import("../src/livekit/session"));

  // Media: the call screen is not under test here, and a real
  // `getUserMedia` would need a browser.
  patchPrototype(CallSessionClass, "publishMutedMic", async () => undefined);
  patchPrototype(CallSessionClass, "teardownMic", async () => undefined);

  const proto = CallSessionClass.prototype as unknown as Record<
    string,
    unknown
  >;
  const realJoin = proto.join as (this: CallSession) => Promise<void>;
  patchPrototype(
    CallSessionClass,
    "join",
    async function (this: CallSession): Promise<void> {
      sessions.push(this);
      stubWire(this.room);
      await realJoin.call(this);
    },
  );
  const realDispose = proto.dispose as (this: CallSession) => Promise<void>;
  patchPrototype(
    CallSessionClass,
    "dispose",
    async function (this: CallSession): Promise<void> {
      disposeCalls += 1;
      await realDispose.call(this);
    },
  );
  const realLeave = proto.leave as (this: CallSession) => Promise<void>;
  patchPrototype(
    CallSessionClass,
    "leave",
    async function (this: CallSession): Promise<void> {
      leaveCalls += 1;
      if (leaveGate !== null) {
        await leaveGate;
      }
      await realLeave.call(this);
    },
  );
});

afterAll(async () => {
  while (restores.length > 0) {
    restores.pop()?.();
  }
  if (registered) {
    registered = false;
    await GlobalRegistrator.unregister();
  }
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

/** `beforeunload` handlers currently registered on `window`. */
const unloadHandlers = new Set<EventListenerOrEventListenerObject>();
let realAddEventListener: typeof window.addEventListener;
let realRemoveEventListener: typeof window.removeEventListener;

let container: HTMLElement;
let root: Root | null;
let navigations: string[];
let logouts: number;

beforeEach(() => {
  sessions.length = 0;
  disposeCalls = 0;
  leaveCalls = 0;
  resetRoomsApi();
  roomsApi.joinResult = joinResponse;
  leaveGate = null;
  unloadHandlers.clear();
  navigations = [];
  logouts = 0;
  globalThis.localStorage.setItem("mono-talk.locale", "en");
  container = document.createElement("div");
  document.body.append(container);
  root = null;

  realAddEventListener = window.addEventListener.bind(window);
  realRemoveEventListener = window.removeEventListener.bind(window);
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void => {
    if (type === "beforeunload") {
      unloadHandlers.add(listener);
    }
    realAddEventListener(type, listener, options);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void => {
    if (type === "beforeunload") {
      unloadHandlers.delete(listener);
    }
    realRemoveEventListener(type, listener, options);
  }) as typeof window.removeEventListener;
});

afterEach(async () => {
  if (root !== null) {
    const mounted = root;
    await act(async () => {
      mounted.unmount();
    });
  }
  // Unmount schedules the deferred dispose; let it land before the next test
  // resets the counters.
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  container.remove();
  window.addEventListener = realAddEventListener;
  window.removeEventListener = realRemoveEventListener;
  // A failing test must not leak the class into the next one.
  document.documentElement.classList.remove("call-overscroll");
  document.body.classList.remove("call-overscroll");
});

function screen(roomId: string): ReactElement {
  return createElement(
    I18nProvider,
    null,
    createElement(RoomScreen, {
      roomId,
      me: ME,
      onLogout: () => {
        logouts += 1;
      },
      onNavigate: (path: string) => {
        navigations.push(path);
      },
    }),
  );
}

async function render(roomId = "room-1"): Promise<void> {
  await act(async () => {
    root = createRoot(container);
    root.render(screen(roomId));
  });
}

async function rerender(roomId: string): Promise<void> {
  const mounted = root;
  if (mounted === null) {
    throw new Error("render() must run first");
  }
  await act(async () => {
    mounted.render(screen(roomId));
  });
}

async function unmount(): Promise<void> {
  const mounted = root;
  if (mounted === null) {
    throw new Error("render() must run first");
  }
  await act(async () => {
    mounted.unmount();
  });
  root = null;
}

/** Flushes the join promise chain and the deferred-dispose timer. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  });
}

function onlySession(): CallSession {
  const [only] = sessions;
  if (only === undefined) {
    throw new Error("RoomScreen did not create a CallSession");
  }
  return only;
}

/** The room name the in-call header renders (AppHeader owns the only h1). */
function headerRoomName(): string | null {
  return container.querySelector("main h2")?.textContent ?? null;
}

async function dispatchBeforeUnload(): Promise<Event> {
  const event = new Event("beforeunload", { cancelable: true });
  await act(async () => {
    window.dispatchEvent(event);
  });
  return event;
}

function byTestId(id: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(
    `[data-testid="${id}"]`,
  );
  if (element === null) {
    throw new Error(`missing ${id}`);
  }
  return element;
}

function dock(): HTMLElement {
  const element = byTestId("mute-button").parentElement;
  if (element === null) {
    throw new Error("the mute button must sit inside the dock");
  }
  return element;
}

function expectClass(element: Element, names: readonly string[]): void {
  for (const name of names) {
    expect({ class: name, present: element.classList.contains(name) }).toEqual({
      class: name,
      present: true,
    });
  }
}

function classNames(element: Element): string[] {
  return Array.from(element.classList).sort();
}

const WIDTH_PREFIXES: readonly string[] = [
  "w-",
  "max-w-",
  "min-w-",
  "size-",
  "basis-",
  "flex-1",
  "flex-auto",
  "flex-none",
  "shrink",
  "grow",
];

function widthClassNames(element: Element): string[] {
  return classNames(element).filter((name) =>
    WIDTH_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
}

function dockWidths(): Readonly<Record<"dock" | "mute" | "leave", string[]>> {
  return {
    dock: widthClassNames(dock()),
    mute: widthClassNames(byTestId("mute-button")),
    leave: widthClassNames(byTestId("leave-button")),
  };
}

const VARIANT_CLASSES: readonly string[] = [
  "border-line-strong",
  "bg-surface-raised",
  "text-primary",
  "hover:bg-surface-sunken",
  "border-danger-line",
  "bg-transparent",
  "text-danger-fg",
  "hover:bg-danger-wash",
];

function outsideVariantClasses(element: Element): string[] {
  return classNames(element).filter((name) => !VARIANT_CLASSES.includes(name));
}

function precedes(earlier: Element, later: Element): boolean {
  return (
    (earlier.compareDocumentPosition(later) &
      globalThis.Node.DOCUMENT_POSITION_FOLLOWING) !==
    0
  );
}

async function press(target: Element): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new globalThis.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

describe("RoomScreen tap-to-join", () => {
  test("mounting the call route joins once, with no join button", async () => {
    await render("room-1");
    await settle();

    expect(roomsApi.joinCalls).toBe(1);
    expect(onlySession().getSnapshot().phase).toBe("connected");
    // The in-call UI is up directly; the prejoin button is gone.
    expect(container.querySelector('[data-testid="join-button"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="transmit-indicator"]'),
    ).not.toBeNull();
  });

  test("StrictMode's setup/cleanup/setup keeps one session and disposes none", async () => {
    let probeEffects = 0;
    function Probe(): null {
      useEffect(() => {
        probeEffects += 1;
      }, []);
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(StrictMode, null, createElement(Probe), screen("room-1")),
      );
    });
    // Guards the assertion below: this React build really does double-invoke.
    expect(probeEffects).toBe(2);

    await settle();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toBe(onlySession());
    expect(roomsApi.joinCalls).toBe(1);
    expect(disposeCalls).toBe(0);
  });

  test("a different roomId replaces the session and disposes the old one", async () => {
    await render("room-1");
    await settle();
    const first = onlySession();
    expect(disposeCalls).toBe(0);

    await rerender("room-2");
    await settle();

    expect(sessions).toHaveLength(2);
    expect(sessions[1]).not.toBe(first);
    expect(roomsApi.joinCalls).toBe(2);
    expect(disposeCalls).toBe(1);
  });

  test("the header shows the room name from the join response", async () => {
    // Hold the join so the pre-response snapshot is observable.
    let release = (): void => undefined;
    roomsApi.joinGate = new Promise<void>((resolve) => {
      release = () => {
        resolve();
      };
    });

    await render("room-1");
    // No prejoin fetch: nothing is known before the join response arrives.
    expect(headerRoomName()).toBe("");

    release();
    await settle();

    expect(headerRoomName()).toBe("Sunday ride");

    // A reconnect must not blank the header: the name is not refetched.
    await act(async () => {
      onlySession().room.emit(RoomEvent.Reconnecting);
    });
    expect(onlySession().getSnapshot().phase).toBe("reconnecting");
    expect(headerRoomName()).toBe("Sunday ride");
  });

  test("the in-call room name sits in a centred header row", async () => {
    await render("room-1");
    await settle();

    const name = container.querySelector<HTMLElement>("main h2");
    expect(name).not.toBeNull();
    const row = name?.parentElement;
    expect(row).not.toBeNull();
    // The row is a full-width flex box that centres its only child; the
    // pre-fix row was `justify-between` with a stale gap-3 spacer.
    expect(row?.className).toContain("w-full");
    expect(row?.className).toContain("justify-center");
    expect(row?.className).not.toContain("justify-between");
    expect(row?.children).toHaveLength(1);
    expect(row?.firstElementChild).toBe(name);
    // The name keeps its own truncation so a long room name cannot stretch it.
    expect(name?.className).toContain("truncate");
    expect(name?.className).toContain("min-w-0");
  });
});

describe("in-call reload guard (#2824)", () => {
  test("the call-overscroll class sits on html and body while InCall is mounted", async () => {
    await render("room-1");
    await settle();

    expect(document.documentElement.classList.contains("call-overscroll")).toBe(
      true,
    );
    expect(document.body.classList.contains("call-overscroll")).toBe(true);

    // Reconnecting keeps the in-call screen mounted, so the guard stays too.
    await act(async () => {
      onlySession().room.emit(RoomEvent.Reconnecting);
    });
    expect(document.documentElement.classList.contains("call-overscroll")).toBe(
      true,
    );

    const mounted = root;
    if (mounted === null) {
      throw new Error("render() must run first");
    }
    await act(async () => {
      mounted.unmount();
    });
    root = null;

    expect(document.documentElement.classList.contains("call-overscroll")).toBe(
      false,
    );
    expect(document.body.classList.contains("call-overscroll")).toBe(false);
  });

  test("beforeunload is guarded only while connected or reconnecting", async () => {
    let release = (): void => undefined;
    roomsApi.joinGate = new Promise<void>((resolve) => {
      release = () => {
        resolve();
      };
    });

    await render("room-1");

    // Still connecting: a reload loses nothing the rider cannot redo.
    expect(onlySession().getSnapshot().phase).toBe("connecting");
    expect(unloadHandlers.size).toBe(0);
    const connecting = await dispatchBeforeUnload();
    expect(connecting.defaultPrevented).toBe(false);

    release();
    await settle();
    expect(onlySession().getSnapshot().phase).toBe("connected");
    expect(unloadHandlers.size).toBe(1);
    const connected = await dispatchBeforeUnload();
    expect(connected.defaultPrevented).toBe(true);
    // The legacy `returnValue` assignment is what Chrome shows the dialog for.
    expect((connected as Event & { returnValue?: unknown }).returnValue).toBe(
      "",
    );

    // Reconnecting swaps the phase without re-registering the listener twice.
    await act(async () => {
      onlySession().room.emit(RoomEvent.Reconnecting);
    });
    expect(unloadHandlers.size).toBe(1);
    const reconnecting = await dispatchBeforeUnload();
    expect(reconnecting.defaultPrevented).toBe(true);

    await act(async () => {
      onlySession().room.emit(RoomEvent.Reconnected);
    });
    expect(unloadHandlers.size).toBe(1);

    // Leaving drops the phase to `left`: the listener must be gone, and the
    // toggling must not have left a duplicate behind.
    await act(async () => {
      await onlySession().leave();
    });
    expect(onlySession().getSnapshot().phase).toBe("left");
    expect(unloadHandlers.size).toBe(0);
    const idle = await dispatchBeforeUnload();
    expect(idle.defaultPrevented).toBe(false);
  });

  test("Leave is intentional: no beforeunload prompt after the tap", async () => {
    // Hold the teardown: the phase stays `connected` while it runs, so only
    // the tap itself (not the phase change) can silence the guard.
    let release = (): void => undefined;
    leaveGate = new Promise<void>((resolve) => {
      release = () => {
        resolve();
      };
    });

    await render("room-1");
    await settle();
    expect(onlySession().getSnapshot().phase).toBe("connected");
    expect(unloadHandlers.size).toBe(1);

    const leave = container.querySelector<HTMLButtonElement>(
      '[data-testid="leave-button"]',
    );
    expect(leave).not.toBeNull();
    await act(async () => {
      leave?.dispatchEvent(
        new globalThis.window.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(leaveCalls).toBe(1);
    // Still connected and still armed, yet the tap must already be silent.
    expect(onlySession().getSnapshot().phase).toBe("connected");
    expect(unloadHandlers.size).toBe(1);
    const event = await dispatchBeforeUnload();
    expect(event.defaultPrevented).toBe(false);

    release();
    await settle();
    expect(onlySession().getSnapshot().phase).toBe("left");
    expect(navigations).toEqual(["/rooms"]);
    expect(unloadHandlers.size).toBe(0);
  });
});

describe("in-call cradle dock (#2897)", () => {
  test("one section hosts the circle first and the dock second", async () => {
    await render("room-1");
    await settle();

    const indicator = container.querySelector<HTMLElement>(
      '[data-testid="transmit-indicator"]',
    );
    expect(indicator).not.toBeNull();
    const section = indicator?.parentElement ?? null;
    expect(section).not.toBeNull();
    expect(section?.tagName).toBe("SECTION");
    expectClass(section as Element, ["flex", "flex-col", "items-center"]);
    expect(section?.children).toHaveLength(2);
    expect(section?.firstElementChild).toBe(indicator);
    expect(section?.children[1]).toBe(dock());
    expectClass(indicator as Element, ["h-44", "w-44"]);
  });

  test("the dock carries the welded pill shell classes", async () => {
    await render("room-1");
    await settle();

    expectClass(dock(), [
      "-mt-7",
      "flex",
      "items-center",
      "gap-1",
      "rounded-full",
      "border",
      "border-line",
      "bg-surface-panel",
      "p-1",
      "shadow-lg",
    ]);
  });

  test("the dock holds mute, an aria-hidden 1px divider and leave in that order", async () => {
    await render("room-1");
    await settle();

    const shell = dock();
    expect(shell.children).toHaveLength(3);
    const [mute, divider, leave] = Array.from(shell.children);
    expect(mute?.getAttribute("data-testid")).toBe("mute-button");
    expect(leave?.getAttribute("data-testid")).toBe("leave-button");
    expect(divider?.tagName).toBe("SPAN");
    expect(divider?.getAttribute("aria-hidden")).toBe("true");
    expectClass(divider as Element, ["h-6", "w-px", "shrink-0", "self-center", "bg-line"]);
    expect(precedes(mute as Element, divider as Element)).toBe(true);
    expect(precedes(divider as Element, leave as Element)).toBe(true);
  });

  test("both dock actions are 60px pills and never square 44px buttons", async () => {
    await render("room-1");
    await settle();

    for (const id of ["mute-button", "leave-button"]) {
      const action = byTestId(id);
      expectClass(action, ["rounded-full", "min-h-[60px]"]);
      expect(action.classList.contains("rounded-lg")).toBe(false);
      expect(action.classList.contains("min-h-11")).toBe(false);
    }
    expectClass(byTestId("leave-button"), [
      "border-transparent",
      "bg-transparent",
      "text-secondary",
    ]);
  });

  test("mute keeps aria-pressed and swaps label and variant with the mute state", async () => {
    await render("room-1");
    await settle();

    const mute = byTestId("mute-button");
    expect(mute.getAttribute("aria-pressed")).toBe("false");
    expect(mute.textContent).toBe("Mute");
    expectClass(mute, ["border-line-strong", "bg-surface-raised", "text-primary"]);
    expect(mute.classList.contains("border-danger-line")).toBe(false);

    await press(mute);
    expect(onlySession().controller.getSnapshot().isMuted).toBe(true);
    const muted = byTestId("mute-button");
    expect(muted.getAttribute("aria-pressed")).toBe("true");
    expect(muted.textContent).toBe("Unmute");
    expectClass(muted, ["border-danger-line", "bg-transparent", "text-danger-fg"]);
    expect(muted.classList.contains("border-line-strong")).toBe(false);

    await press(muted);
    expect(onlySession().controller.getSnapshot().isMuted).toBe(false);
    const unmuted = byTestId("mute-button");
    expect(unmuted.getAttribute("aria-pressed")).toBe("false");
    expect(unmuted.textContent).toBe("Mute");
    expectClass(unmuted, ["border-line-strong", "bg-surface-raised", "text-primary"]);
  });

  test("leave still calls leave() exactly once", async () => {
    await render("room-1");
    await settle();

    await press(byTestId("leave-button"));
    await settle();

    expect(leaveCalls).toBe(1);
    expect(navigations).toEqual(["/rooms"]);
  });

  test("an error callout follows the dock and precedes the riders card", async () => {
    await render("room-1");
    await settle();

    await act(async () => {
      onlySession().controller.notifyPermissionDenied();
    });

    const callout = container.querySelector<HTMLElement>('main [role="alert"]');
    expect(callout).not.toBeNull();
    expect(callout?.textContent).toContain("Microphone blocked");
    expect(callout?.parentElement?.tagName).toBe("MAIN");
    const riders = container.querySelector<HTMLElement>(
      '[data-testid="participants"]',
    );
    expect(riders).not.toBeNull();
    expect(precedes(dock(), callout as Element)).toBe(true);
    expect(precedes(callout as Element, riders as Element)).toBe(true);
  });
});

describe("fixed dock width (#2900)", () => {
  test("the dock and both actions carry fixed width classes", async () => {
    await render("room-1");
    await settle();

    expect(dockWidths()).toEqual({
      dock: ["max-w-full", "w-[20rem]"],
      mute: ["flex-1"],
      leave: ["w-[5.25rem]"],
    });
  });

  test("a mute toggle changes no width class anywhere in the dock", async () => {
    await render("room-1");
    await settle();

    const shell = classNames(dock());
    const leave = classNames(byTestId("leave-button"));
    const muteOutsideVariant = outsideVariantClasses(byTestId("mute-button"));
    const widths = dockWidths();
    expect(byTestId("mute-button").textContent).toBe("Mute");

    await press(byTestId("mute-button"));
    expect(byTestId("mute-button").textContent).toBe("Unmute");
    expect(classNames(dock())).toEqual(shell);
    expect(classNames(byTestId("leave-button"))).toEqual(leave);
    expect(outsideVariantClasses(byTestId("mute-button"))).toEqual(
      muteOutsideVariant,
    );
    expect(dockWidths()).toEqual(widths);

    await press(byTestId("mute-button"));
    expect(byTestId("mute-button").textContent).toBe("Mute");
    expect(classNames(dock())).toEqual(shell);
    expect(classNames(byTestId("leave-button"))).toEqual(leave);
    expect(outsideVariantClasses(byTestId("mute-button"))).toEqual(
      muteOutsideVariant,
    );
    expect(dockWidths()).toEqual(widths);
  });

  test("en and ru differ in labels only, never in width classes", async () => {
    await render("room-1");
    await settle();

    expect(byTestId("mute-button").textContent).toBe("Mute");
    expect(byTestId("leave-button").textContent).toBe("Leave");
    const en = {
      dock: classNames(dock()),
      widths: dockWidths(),
    };
    await unmount();

    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render("room-1");
    await settle();

    expect(byTestId("mute-button").textContent).toBe("Выключить микрофон");
    expect(byTestId("leave-button").textContent).toBe("Выйти");
    expect(classNames(dock())).toEqual(en.dock);
    expect(dockWidths()).toEqual(en.widths);

    await press(byTestId("mute-button"));
    expect(byTestId("mute-button").textContent).toBe("Включить микрофон");
    expect(classNames(dock())).toEqual(en.dock);
    expect(dockWidths()).toEqual(en.widths);
  });
});
