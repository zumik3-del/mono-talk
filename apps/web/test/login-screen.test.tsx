import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

interface LoginMethods {
  readonly google: boolean;
  readonly local: boolean;
}

/** Mutable per-test answers for the mocked `/auth` client module. */
const state: {
  methods: LoginMethods;
  error: Error | null;
  submitted: Array<{ email: string; password: string }>;
} = {
  methods: { google: true, local: false },
  error: null,
  submitted: [],
};

mock.module("../src/api/auth", () => ({
  fetchLoginMethods: (): Promise<LoginMethods> =>
    Promise.resolve(state.methods),
  devLogin: (email: string, password: string): Promise<void> => {
    state.submitted.push({ email, password });
    return state.error === null
      ? Promise.resolve()
      : Promise.reject(state.error);
  },
  googleLoginUrl: (next: string): string =>
    `/api/auth/google/start?next=${encodeURIComponent(next)}`,
}));

type LoginScreenModule = typeof import("../src/screens/LoginScreen");
type I18nModule = typeof import("../src/i18n");
type ClientModule = typeof import("../src/api/client");

let LoginScreen: LoginScreenModule["LoginScreen"];
let I18nProvider: I18nModule["I18nProvider"];
let ApiRequestError: ClientModule["ApiRequestError"];

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/login" });
  // `useEffect` must run synchronously inside `act`.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ LoginScreen } = await import("../src/screens/LoginScreen"));
  ({ I18nProvider } = await import("../src/i18n"));
  ({ ApiRequestError } = await import("../src/api/client"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: Root | null;

beforeEach(() => {
  state.methods = { google: true, local: false };
  state.error = null;
  state.submitted = [];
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

async function render(expired = false): Promise<void> {
  const element: ReactElement = createElement(
    I18nProvider,
    null,
    createElement(LoginScreen, { expired }),
  );
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
}

function googleLink(): HTMLAnchorElement | null {
  return container.querySelector<HTMLAnchorElement>('a[href*="google/start"]');
}

function localForm(): HTMLFormElement | null {
  return container.querySelector<HTMLFormElement>("form");
}

/** The "or" divider is rendered only when both methods are available. */
function hasOrSeparator(): boolean {
  return Array.from(localForm()?.querySelectorAll("p") ?? []).some(
    (element) => element.textContent === "or",
  );
}

async function submitLocalForm(): Promise<void> {
  const form = localForm();
  if (form === null) {
    throw new Error("the local form must be rendered");
  }
  await act(async () => {
    form.dispatchEvent(
      new globalThis.window.Event("submit", {
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

describe("LoginScreen method rendering", () => {
  test("renders only the Google button when google is true and local is false", async () => {
    state.methods = { google: true, local: false };
    await render();

    expect(googleLink()).not.toBeNull();
    expect(googleLink()?.getAttribute("href")).toBe(
      "/api/auth/google/start?next=%2F",
    );
    expect(localForm()).toBeNull();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.textContent).not.toContain("Local test sign-in");
  });

  test("renders only the local form when local is true and google is false", async () => {
    state.methods = { google: false, local: true };
    await render();

    expect(googleLink()).toBeNull();
    expect(localForm()).not.toBeNull();
    expect(container.querySelector('input[type="email"]')).not.toBeNull();
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(container.textContent).toContain("Local test sign-in");
    // The "or" separator belongs to the combined form only.
    expect(hasOrSeparator()).toBe(false);
  });

  test("renders both forms when both methods are enabled", async () => {
    state.methods = { google: true, local: true };
    await render();

    expect(googleLink()).not.toBeNull();
    expect(localForm()).not.toBeNull();
    expect(hasOrSeparator()).toBe(true);
  });

  test("renders neither form when no method is enabled", async () => {
    state.methods = { google: false, local: false };
    await render();

    expect(googleLink()).toBeNull();
    expect(localForm()).toBeNull();
    expect(container.textContent).not.toContain("Local test sign-in");
  });
});

describe("LoginScreen local-login error mapping", () => {
  const cases: ReadonlyArray<{
    readonly status: number;
    readonly code: "UNAUTHENTICATED" | "NOT_ALLOWED" | "RATE_LIMITED";
    readonly message: string;
  }> = [
    {
      status: 401,
      code: "UNAUTHENTICATED",
      message: "Wrong email or password.",
    },
    {
      status: 403,
      code: "NOT_ALLOWED",
      message: "This email is not on the allowlist.",
    },
    {
      status: 429,
      code: "RATE_LIMITED",
      message: "Too many requests. Wait a moment and retry.",
    },
  ];

  for (const item of cases) {
    test(`maps a ${item.status} ${item.code} to a safe message`, async () => {
      state.methods = { google: false, local: true };
      await render();

      state.error = new ApiRequestError("server text must not leak", item.status, item.code);
      await submitLocalForm();

      expect(state.submitted).toHaveLength(1);
      expect(container.textContent).toContain(item.message);
      expect(container.textContent).not.toContain("server text must not leak");
      expect(container.textContent).not.toContain(item.code);
      // The form stays available for a retry.
      expect(localForm()).not.toBeNull();
    });
  }

  test("maps a disabled local login (404) to the dev-disabled message", async () => {
    state.methods = { google: false, local: true };
    await render();

    state.error = new ApiRequestError("server text must not leak", 404, "NOT_FOUND");
    await submitLocalForm();

    expect(container.textContent).toContain(
      "Local sign-in is not enabled on this server.",
    );
    expect(container.textContent).not.toContain("server text must not leak");
  });

  test("a form submission calls the local login client exactly once", async () => {
    state.methods = { google: false, local: true };
    await render();

    await submitLocalForm();

    expect(state.submitted).toHaveLength(1);
  });
});
