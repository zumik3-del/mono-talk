import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  AdminAllowlistEntry,
  AdminUserEntry,
  MeResponse,
} from "@mono-talk/shared";

/**
 * The admin screen after #2851.
 *
 * Two adoption changes are pinned here:
 *
 * - the in-flight action is a single `BusyAction`, so only the row that owns it
 *   is disabled (`busy.kind` + the row's own reason); before #2851 a single
 *   boolean disabled every row while one request ran;
 * - the "cannot remove the admin address" reason is visible text inside the row
 *   instead of a `title` tooltip on the disabled button, which a touch device
 *   could never reveal.
 */

const ADMIN_ME: MeResponse = {
  user: {
    id: "admin-1",
    email: "admin@example.com",
    name: "Admin",
    pictureUrl: null,
    isAdmin: true,
  },
  session: {
    expiresAt: "2027-01-01T00:00:00.000Z",
    absoluteExpiresAt: "2027-01-02T00:00:00.000Z",
  },
};

function allowlistEntry(
  email: string,
  overrides: Partial<AdminAllowlistEntry> = {},
): AdminAllowlistEntry {
  return {
    email,
    source: "admin",
    addedBy: { id: "admin-1", name: "Admin" },
    createdAt: "2026-01-02T10:00:00.000Z",
    userId: null,
    lastLoginAt: null,
    ...overrides,
  };
}

function userEntry(
  overrides: Partial<AdminUserEntry> & Pick<AdminUserEntry, "id" | "email">,
): AdminUserEntry {
  return {
    name: "Rider",
    pictureUrl: null,
    isAdmin: false,
    createdAt: "2026-01-02T10:00:00.000Z",
    lastLoginAt: "2026-01-03T10:00:00.000Z",
    sessionCount: 1,
    ...overrides,
  };
}

/** A promise the test settles by hand, so an action stays in flight. */
interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function gate(): Gate {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Mutable per-test answers for the mocked `/auth` client module. */
const state: {
  entries: AdminAllowlistEntry[];
  users: AdminUserEntry[];
  removeGate: Gate;
  revokeGate: Gate;
  removed: string[];
  revoked: string[];
} = {
  entries: [],
  users: [],
  removeGate: gate(),
  revokeGate: gate(),
  removed: [],
  revoked: [],
};

mock.module("../src/api/auth", () => ({
  fetchMe: (): Promise<MeResponse> => Promise.resolve(ADMIN_ME),
  logout: (): Promise<void> => Promise.resolve(),
  googleLoginUrl: (next: string): string =>
    `/api/auth/google/start?next=${encodeURIComponent(next)}`,
  fetchLoginMethods: (): Promise<{ google: boolean; local: boolean }> =>
    Promise.resolve({ google: true, local: false }),
  devLogin: (): Promise<void> => Promise.resolve(),
  fetchAllowlist: (): Promise<AdminAllowlistEntry[]> =>
    Promise.resolve(state.entries),
  fetchAdminUsers: (): Promise<AdminUserEntry[]> => Promise.resolve(state.users),
  addAllowedEmail: (email: string): Promise<AdminAllowlistEntry> =>
    Promise.resolve(allowlistEntry(email)),
  removeAllowedEmail: (email: string): Promise<void> => {
    state.removed.push(email);
    return state.removeGate.promise;
  },
  revokeUser: (userId: string): Promise<void> => {
    state.revoked.push(userId);
    return state.revokeGate.promise;
  },
}));

type AdminScreenModule = typeof import("../src/screens/AdminScreen");
type I18nModule = typeof import("../src/i18n");

let AdminScreen: AdminScreenModule["AdminScreen"];
let I18nProvider: I18nModule["I18nProvider"];

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/admin" });
  // `useEffect` must run synchronously inside `act`.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  ({ AdminScreen } = await import("../src/screens/AdminScreen"));
  ({ I18nProvider } = await import("../src/i18n"));
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: Root | null;

beforeEach(() => {
  state.removeGate = gate();
  state.revokeGate = gate();
  state.removed = [];
  state.revoked = [];
  state.entries = [
    // The signed-in admin: removable never, so the reason must be visible.
    allowlistEntry("admin@example.com", { source: "bootstrap", addedBy: null }),
    allowlistEntry("rider.one@example.com"),
    allowlistEntry("rider.two@example.com"),
  ];
  state.users = [
    userEntry({
      id: "admin-1",
      email: "admin@example.com",
      name: "Admin",
      isAdmin: true,
      sessionCount: 2,
    }),
    userEntry({ id: "user-1", email: "rider.one@example.com", sessionCount: 1 }),
    userEntry({ id: "user-2", email: "rider.two@example.com", sessionCount: 0 }),
  ];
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
    createElement(AdminScreen, {
      me: ADMIN_ME,
      onLogout: () => {},
      onNavigate: () => {},
    }),
  );
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) {
      await Promise.resolve();
    }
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

function actionButton(row: Element, label: string): HTMLButtonElement | null {
  return (
    [...row.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === label,
    ) ?? null
  );
}

/** The allowlist row for `email` (the one carrying a Remove action). */
function allowlistRow(email: string): HTMLLIElement | null {
  return (
    [...container.querySelectorAll<HTMLLIElement>("li")].find(
      (row) =>
        (row.textContent ?? "").includes(email) &&
        actionButton(row, "Remove") !== null,
    ) ?? null
  );
}

/** The users row for `email` (the one carrying a Revoke action). */
function usersRow(email: string): HTMLLIElement | null {
  return (
    [...container.querySelectorAll<HTMLLIElement>("li")].find(
      (row) =>
        (row.textContent ?? "").includes(email) &&
        actionButton(row, "Revoke") !== null,
    ) ?? null
  );
}

function removeButton(email: string): HTMLButtonElement | null {
  const row = allowlistRow(email);
  return row === null ? null : actionButton(row, "Remove");
}

function revokeButton(email: string): HTMLButtonElement | null {
  const row = usersRow(email);
  return row === null ? null : actionButton(row, "Revoke");
}

function addButton(): HTMLButtonElement | null {
  const form = container.querySelector("form");
  return form === null ? null : actionButton(form, "Add email");
}

describe("AdminScreen per-row busy state (#2851)", () => {
  test("a pending removal disables only that row's action", async () => {
    await render();

    await click(removeButton("rider.one@example.com") as HTMLButtonElement);

    // The other rows stay usable: the in-flight action is per row, not global.
    expect(removeButton("rider.two@example.com")?.disabled).toBe(false);
    expect(removeButton("rider.two@example.com")?.getAttribute("aria-busy")).toBeNull();
    // So does the unrelated allowlist form submit.
    expect(addButton()?.disabled).toBe(false);
    expect(addButton()?.getAttribute("aria-busy")).toBeNull();

    const busy = removeButton("rider.one@example.com");
    expect(busy?.disabled).toBe(true);
    expect(busy?.getAttribute("aria-busy")).toBe("true");
    expect(state.removed).toEqual(["rider.one@example.com"]);
  });

  test("the busy row is live again once the removal settles", async () => {
    await render();

    await click(removeButton("rider.one@example.com") as HTMLButtonElement);
    state.removeGate.open();
    await settle();

    const done = removeButton("rider.one@example.com");
    expect(done?.disabled).toBe(false);
    expect(done?.getAttribute("aria-busy")).toBeNull();
    // The reload after the removal re-renders the list.
    expect(state.removed).toEqual(["rider.one@example.com"]);
  });

  test("a pending revoke disables only its own user row", async () => {
    await render();

    await click(revokeButton("rider.one@example.com") as HTMLButtonElement);

    // Only the revoked row is busy; every other row and the add form stay live.
    expect(revokeButton("admin@example.com")?.disabled).toBe(false);
    // A user without sessions stays disabled for its own reason, not the busy one.
    expect(revokeButton("rider.two@example.com")?.disabled).toBe(true);
    expect(revokeButton("rider.two@example.com")?.getAttribute("aria-busy")).toBeNull();
    // The unrelated add action keeps its own state.
    expect(addButton()?.disabled).toBe(false);
    expect(addButton()?.getAttribute("aria-busy")).toBeNull();

    expect(revokeButton("rider.one@example.com")?.disabled).toBe(true);
    expect(revokeButton("rider.one@example.com")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(state.revoked).toEqual(["user-1"]);
  });
});

describe("AdminScreen cannot-remove reason (#2851)", () => {
  test("the reason is visible row text, not a title tooltip", async () => {
    await render();

    const row = allowlistRow("admin@example.com");
    const remove = removeButton("admin@example.com");
    expect(row).not.toBeNull();
    expect(remove?.disabled).toBe(true);
    expect(remove?.hasAttribute("title")).toBe(false);

    const reason = [...(row?.querySelectorAll("p") ?? [])].find(
      (paragraph) =>
        paragraph.textContent ===
        "The ADMIN_EMAIL address cannot be removed here.",
    );
    expect(reason).toBeDefined();
    // Visible copy: not screen-reader-only, and part of the row's text.
    expect(reason?.className).not.toContain("sr-only");
    expect(row?.textContent).toContain(
      "The ADMIN_EMAIL address cannot be removed here.",
    );
  });

  test("only the admin's own row carries the reason", async () => {
    await render();

    expect(allowlistRow("rider.one@example.com")?.textContent).not.toContain(
      "cannot be removed",
    );
    expect(removeButton("rider.one@example.com")?.hasAttribute("title")).toBe(
      false,
    );
    expect(removeButton("rider.one@example.com")?.disabled).toBe(false);
  });
});
