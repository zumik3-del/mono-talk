import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MeResponse } from "@mono-talk/shared";

/**
 * The pre-session and forbidden screens after #2851.
 *
 * The forbidden screen is no longer a standalone full-screen component: it is
 * folded into `AuthShell`, which owns the app title and the locale switch, so a
 * signed-in non-admin can still change language. These tests pin that adoption
 * (`App` routing decides which shell renders) together with the loading, error
 * and no-access copy that must survive it.
 */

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

/** Mutable per-test answer for the mocked `/auth` client module. */
const state: {
  me: MeResponse;
  error: unknown;
  pending: boolean;
  meCalls: number;
  logouts: number;
} = {
  me: ME,
  error: null,
  pending: false,
  meCalls: 0,
  logouts: 0,
};

mock.module("../src/api/auth", () => ({
  fetchMe: (): Promise<MeResponse> => {
    state.meCalls += 1;
    if (state.pending) {
      return new Promise<MeResponse>(() => {
        // Never settles: the loading screen must stay on screen.
      });
    }
    return state.error === null
      ? Promise.resolve(state.me)
      : Promise.reject(state.error);
  },
  logout: (): Promise<void> => {
    state.logouts += 1;
    return Promise.resolve();
  },
  googleLoginUrl: (next: string): string =>
    `/api/auth/google/start?next=${encodeURIComponent(next)}`,
  fetchLoginMethods: (): Promise<{ google: boolean; local: boolean }> =>
    Promise.resolve({ google: true, local: false }),
  devLogin: (): Promise<void> => Promise.resolve(),
  fetchAllowlist: (): Promise<never[]> => Promise.resolve([]),
  addAllowedEmail: (): Promise<never> =>
    Promise.reject(new Error("addAllowedEmail must not be called")),
  removeAllowedEmail: (): Promise<never> =>
    Promise.reject(new Error("removeAllowedEmail must not be called")),
  fetchAdminUsers: (): Promise<never[]> => Promise.resolve([]),
  revokeUser: (): Promise<never> =>
    Promise.reject(new Error("revokeUser must not be called")),
}));

type AppModule = typeof import("../src/App");
type I18nModule = typeof import("../src/i18n");
type ClientModule = typeof import("../src/api/client");

let App: AppModule["App"];
let I18nProvider: I18nModule["I18nProvider"];
let ApiRequestError: ClientModule["ApiRequestError"];

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/admin" });
  // `useEffect` must run synchronously inside `act`.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ App } = await import("../src/App"));
  ({ I18nProvider } = await import("../src/i18n"));
  ({ ApiRequestError } = await import("../src/api/client"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: Root | null;

beforeEach(() => {
  state.me = ME;
  state.error = null;
  state.pending = false;
  state.meCalls = 0;
  state.logouts = 0;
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

async function renderAt(path: string): Promise<void> {
  globalThis.history.pushState({}, "", path);
  const element: ReactElement = createElement(
    I18nProvider,
    null,
    createElement(App),
  );
  await act(async () => {
    root = createRoot(container);
    root.render(element);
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

function button(label: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === label,
    ) ?? null
  );
}

/** The locale toggle `AuthShell` renders in its header. */
function localeSwitch(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="group"]');
}

function localeButton(code: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll<HTMLButtonElement>('[role="group"] button')]
      .find((candidate) => candidate.textContent === code) ?? null
  );
}

describe("App forbidden screen (#2851)", () => {
  test("a non-admin on /admin keeps the app title and the locale switch", async () => {
    await renderAt("/admin");

    expect(container.textContent).toContain("Not allowed");
    expect(container.textContent).toContain(
      "This page is only available to the admin.",
    );
    // One shell for the pre-session screens: app title, locale switch, actions.
    expect(container.querySelector("h1")?.textContent).toBe("Mono Talk");
    expect(localeSwitch()?.getAttribute("aria-label")).toBe("Language");
    expect(container.querySelectorAll('[role="group"] button')).toHaveLength(2);
    expect(button("Back to rooms")).not.toBeNull();
    expect(button("Log out")).not.toBeNull();
  });

  test("the forbidden screen switches language in place", async () => {
    await renderAt("/admin");

    expect(localeButton("RU")?.getAttribute("aria-pressed")).toBe("false");
    expect(localeButton("EN")?.getAttribute("aria-pressed")).toBe("true");
    expect(localeButton("RU")?.getAttribute("aria-label")).toBe(
      "Switch language to RU",
    );

    await click(localeButton("RU") as HTMLButtonElement);

    expect(container.textContent).toContain("Недоступно");
    expect(container.textContent).toContain("Эта страница доступна только админу.");
    expect(container.textContent).not.toContain("Not allowed");
    expect(localeButton("RU")?.getAttribute("aria-pressed")).toBe("true");
    expect(localeButton("RU")?.getAttribute("aria-label")).toBe(
      "Переключить язык на RU",
    );
    expect(globalThis.localStorage.getItem("mono-talk.locale")).toBe("ru");
  });

  test("logging out from the forbidden screen ends the session", async () => {
    await renderAt("/admin");

    await click(button("Log out") as HTMLButtonElement);

    expect(state.logouts).toBe(1);
    expect(container.textContent).toContain("Sign in");
  });
});

describe("App no-access screen (#2851)", () => {
  test("a NOT_ALLOWED session still renders the no-access copy and the switch", async () => {
    state.error = new ApiRequestError("not allowed", 403, "NOT_ALLOWED");
    await renderAt("/");

    expect(container.textContent).toContain("No access");
    expect(container.textContent).toContain(
      "This Google account is not allowed to use Mono Talk.",
    );
    expect(container.textContent).toContain(
      "Ask the admin to add your email, then sign in again.",
    );
    expect(localeSwitch()).not.toBeNull();
    const back = container.querySelector<HTMLAnchorElement>('a[href="/login"]');
    expect(back?.textContent).toBe("Back to sign in");
  });
});

describe("App loading and error states (#2842, #2851)", () => {
  test("the loading shell renders the session copy and the switch", async () => {
    state.pending = true;
    await renderAt("/rooms");

    expect(container.textContent).toContain("Checking your session...");
    expect(container.querySelector("h1")?.textContent).toBe("Mono Talk");
    expect(localeSwitch()).not.toBeNull();
    expect(state.meCalls).toBe(1);
  });

  test("a failed session request offers a retry that re-asks /me", async () => {
    state.error = new Error("network down");
    // `App` logs the failure; keep the expected noise out of the test output.
    const originalError = console.error;
    console.error = () => {};
    try {
      await renderAt("/rooms");

      expect(container.textContent).toContain("Could not check the session.");
      expect(localeSwitch()).not.toBeNull();
      const retry = button("Retry");
      expect(retry).not.toBeNull();
      expect(state.meCalls).toBe(1);

      await click(retry as HTMLButtonElement);
    } finally {
      console.error = originalError;
    }

    expect(state.meCalls).toBe(2);
    expect(container.textContent).toContain("Could not check the session.");
  });
});
