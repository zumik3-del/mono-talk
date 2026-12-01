import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * Service worker retirement (`src/main.tsx`).
 *
 * The build ships no worker, but a tab loaded from an older deploy can still
 * be controlled by one. Start-up must drop every registration and cache, and
 * reload the controlled document exactly once per tab session so the page is
 * re-fetched from the network. `main.tsx` runs its retirement at module scope,
 * so each simulated page load imports it under a fresh cache-busting specifier
 * — the same effect as a new document evaluating the entry module.
 */

const RETIRED_KEY = "mono-talk:service-worker-retired";

interface FakeRegistration {
  active: boolean;
  unregister: () => Promise<boolean>;
}

const state = {
  /** Whether the document is controlled by a worker from an older deploy. */
  controlled: true,
  registrations: [] as FakeRegistration[],
  cacheNames: new Set<string>(),
  unregisterCalls: 0,
  cacheDeleteCalls: 0,
  reloads: 0,
  failCleanup: false,
  pageErrors: [] as unknown[],
  consoleErrors: [] as unknown[][],
};

/** One load of the entry module; a new specifier forces a fresh evaluation. */
let loadCount = 0;

function loadMain(): Promise<unknown> {
  loadCount += 1;
  return import(`../src/main.tsx?load=${loadCount}`);
}

/** Lets the best-effort retirement promise settle. */
async function settle(): Promise<void> {
  await Bun.sleep(25);
}

function addRegistration(): FakeRegistration {
  const registration: FakeRegistration = {
    active: true,
    unregister: (): Promise<boolean> => {
      state.unregisterCalls += 1;
      registration.active = false;
      return Promise.resolve(true);
    },
  };
  state.registrations.push(registration);
  return registration;
}

function activeRegistrations(): FakeRegistration[] {
  return state.registrations.filter((registration) => registration.active);
}

function seedStaleWorker(): void {
  addRegistration();
  addRegistration();
  state.cacheNames.add("workbox-precache-v2");
  state.cacheNames.add("mono-talk-old-bundle");
}

function expectRenderedShell(): void {
  const root = document.getElementById("root");
  expect(root).not.toBeNull();
  expect(root?.children.length ?? 0).toBeGreaterThan(0);
  expect((root?.textContent ?? "").trim().length).toBeGreaterThan(0);
  expect(document.documentElement.dataset.theme).toBe("default");
}

/**
 * Console noise that belongs to the retirement path: dropping worker
 * registrations, clearing caches and the self-heal reload.
 *
 * The entry module also mounts `App`, whose `/me` request is not the subject of
 * these tests. Its answer is not owned by this file either: whichever suite
 * registers a `mock.module("../src/api/auth")` last wins for the whole process
 * (Bun loads every test file before running any of them, and a module mock is
 * not scoped to its file). A leftover mock rejects with its own error, so
 * `App` can log `session request failed` before the retirement is judged. That
 * message says nothing about the behaviour under test, so only errors naming
 * the worker/cache/reload path count as a retirement failure here.
 */
const RETIREMENT_ERROR =
  /service.?worker|registration|caches?|unregister|retire|reload/i;

function consoleErrorText(): string[] {
  return state.consoleErrors.map((args) =>
    args
      .map((arg) =>
        arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg),
      )
      .join(" "),
  );
}

function expectNoRetirementErrors(): void {
  // A page error is never expected: the retirement is best effort and must not
  // raise an unhandled rejection even when the cleanup is refused.
  expect(state.pageErrors).toEqual([]);
  expect(
    consoleErrorText().filter((text) => RETIREMENT_ERROR.test(text)),
  ).toEqual([]);
}

const realFetch = globalThis.fetch;
const realConsoleError = console.error;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
  // The entry module boots its own React root instead of being rendered inside
  // `act`, so act warnings must not count as page errors. Other suites set this
  // flag and leave it on.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    false;

  // The shell renders the loading state and never resolves, so the assertion
  // target is the app root, not an async screen. A pending `/api/me` keeps the
  // app there without mocking a module (which would leak across test files).
  globalThis.fetch = ((): Promise<Response> =>
    new Promise<Response>(() => {})) as unknown as typeof fetch;

  Object.defineProperty(globalThis.navigator, "serviceWorker", {
    configurable: true,
    value: {
      get controller(): object | null {
        return state.controlled ? { scriptURL: "/sw.js" } : null;
      },
      getRegistrations: (): Promise<FakeRegistration[]> =>
        state.failCleanup
          ? Promise.reject(new Error("service worker store unavailable"))
          : Promise.resolve(activeRegistrations()),
    },
  });

  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      keys: (): Promise<string[]> => Promise.resolve([...state.cacheNames]),
      delete: (cacheName: string): Promise<boolean> => {
        state.cacheDeleteCalls += 1;
        return Promise.resolve(state.cacheNames.delete(cacheName));
      },
    },
  });

  // A real page load would replace the document; the fake location records the
  // reload instead of navigating and keeps `pathname` readable for the shell.
  Object.defineProperty(globalThis.window, "location", {
    configurable: true,
    value: {
      pathname: "/rooms",
      reload: (): void => {
        state.reloads += 1;
      },
    },
  });

  globalThis.window.addEventListener("error", (event) => {
    state.pageErrors.push(event.error ?? event.message);
  });
  globalThis.window.addEventListener("unhandledrejection", (event) => {
    state.pageErrors.push(event.reason);
  });
  console.error = (...args: unknown[]): void => {
    state.consoleErrors.push(args);
  };
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  state.controlled = true;
  state.registrations = [];
  state.cacheNames.clear();
  state.unregisterCalls = 0;
  state.cacheDeleteCalls = 0;
  state.reloads = 0;
  state.failCleanup = false;
  state.pageErrors = [];
  state.consoleErrors = [];
  sessionStorage.clear();
  // A reload starts a new document, so each load gets a fresh root element.
  document.body.innerHTML = '<div id="root"></div>';
});

describe("service worker retirement on start-up", () => {
  test("a controlled page drops every registration and cache, reloads once and renders", async () => {
    seedStaleWorker();
    const cacheNamesBefore = [...state.cacheNames];

    await loadMain();
    await settle();

    // Every registration was unregistered: none is left active.
    expect(state.unregisterCalls).toBe(2);
    expect(activeRegistrations()).toEqual([]);

    // Every cache is gone, not just the precache one.
    expect(cacheNamesBefore.length).toBe(2);
    expect(state.cacheDeleteCalls).toBe(2);
    expect(await caches.keys()).toEqual([]);

    // The controlled document re-fetches itself once, through the network.
    expect(state.reloads).toBe(1);
    expect(sessionStorage.getItem(RETIRED_KEY)).toBe("1");

    // The shell still renders and the retirement reported no failure.
    expectRenderedShell();
    expectNoRetirementErrors();
  });

  test("the self-heal reload happens at most once per tab session", async () => {
    seedStaleWorker();
    await loadMain();
    await settle();
    expect(state.reloads).toBe(1);

    // Second load, as after the reload: a stale controller is still reported
    // and another worker registration shows up. The session marker must stop
    // the reload from repeating while cleanup still runs.
    document.body.innerHTML = '<div id="root"></div>';
    seedStaleWorker();
    await loadMain();
    await settle();

    expect(state.reloads).toBe(1);
    expect(state.unregisterCalls).toBe(4);
    expect(activeRegistrations()).toEqual([]);
    expect(await caches.keys()).toEqual([]);
    expectRenderedShell();
    expectNoRetirementErrors();
  });

  test("an uncontrolled page cleans up without reloading", async () => {
    state.controlled = false;
    seedStaleWorker();

    await loadMain();
    await settle();

    expect(state.unregisterCalls).toBe(2);
    expect(state.cacheDeleteCalls).toBe(2);
    expect(state.reloads).toBe(0);
    expect(sessionStorage.getItem(RETIRED_KEY)).toBeNull();
    expectRenderedShell();
    expectNoRetirementErrors();
  });

  test("a refused cleanup never breaks the shell", async () => {
    seedStaleWorker();
    state.failCleanup = true;

    await loadMain();
    await settle();

    expect(state.reloads).toBe(0);
    expectRenderedShell();
    expectNoRetirementErrors();
  });
});
