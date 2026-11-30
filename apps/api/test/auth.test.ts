import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_SLIDING_TTL_MS,
  type AdminAllowlistEntry,
  type ApiErrorBody,
  type MeResponse,
} from "@mono-talk/shared";
import { createApp } from "../src/app";
import { loadConfig, type ApiConfig } from "../src/config";
import {
  allowedEmails,
  auditEntries,
  oauthStates,
  sessions,
  users,
} from "../src/db/schema";
import { ensureAdminBootstrap } from "../src/db/bootstrap";
import type {
  GoogleCodeExchangeRequest,
  GoogleIdentityClaims,
  GoogleIdTokenVerifier,
  GoogleOAuthClient,
} from "../src/auth/google";
import type {
  RevocationHook,
  RevocationTarget,
} from "../src/auth/revocation";
import { silentLogger } from "../src/logging";
import { createMigratedDatabase } from "./support/database";

const T0 = Date.UTC(2026, 10, 30, 10, 0, 0);
const APP_ORIGIN = "http://localhost:5173";
const ADMIN_EMAIL = "admin@example.com";

class TestClock {
  constructor(public current: number = T0) {}
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}

class FakeGoogle implements GoogleOAuthClient {
  readonly exchanges: GoogleCodeExchangeRequest[] = [];
  nextIdToken = "fake-id-token";

  authorizationUrl(request: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
  }): string {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("state", request.state);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("redirect_uri", request.redirectUri);
    return url.toString();
  }

  async exchangeCode(
    request: GoogleCodeExchangeRequest,
  ): Promise<{ idToken: string }> {
    this.exchanges.push(request);
    return { idToken: this.nextIdToken };
  }
}

class FakeVerifier implements GoogleIdTokenVerifier {
  claims: GoogleIdentityClaims | Error = {
    sub: "sub-rider",
    email: "rider@example.com",
    emailVerified: true,
    name: "Rider",
    pictureUrl: null,
  };

  async verify(idToken: string): Promise<GoogleIdentityClaims> {
    if (idToken !== "fake-id-token") {
      throw new Error("unexpected id_token");
    }
    if (this.claims instanceof Error) {
      throw this.claims;
    }
    return this.claims;
  }
}

class FakeRevocation implements RevocationHook {
  readonly targets: RevocationTarget[] = [];
  async revoke(target: RevocationTarget): Promise<void> {
    this.targets.push(target);
  }
}

interface Harness {
  readonly app: ReturnType<typeof createApp>;
  readonly db: ReturnType<typeof createMigratedDatabase>["handle"]["db"];
  readonly config: ApiConfig;
  readonly clock: TestClock;
  readonly google: FakeGoogle;
  readonly verifier: FakeVerifier;
  readonly revocation: FakeRevocation;
  cleanup(): void;
}

function createHarness(): Harness {
  const temp = createMigratedDatabase();
  const config = loadConfig({
    NODE_ENV: "test",
    ADMIN_EMAIL,
    APP_ORIGIN,
    SESSION_IP_SALT: "test-salt",
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: "test-secret",
  });
  ensureAdminBootstrap(temp.handle.db, ADMIN_EMAIL, new Date(T0));

  const clock = new TestClock();
  const google = new FakeGoogle();
  const verifier = new FakeVerifier();
  const revocation = new FakeRevocation();
  const app = createApp({
    version: "test",
    uptime: () => 0,
    database: temp.handle,
    config,
    auth: {
      clock,
      google,
      idTokenVerifier: verifier,
      revocation,
      logger: silentLogger,
    },
  });

  return {
    app,
    db: temp.handle.db,
    config,
    clock,
    google,
    verifier,
    revocation,
    cleanup: temp.cleanup,
  };
}

function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const raw = response.headers.get("set-cookie");
  return raw === null ? [] : [raw];
}

function cookieValue(cookies: readonly string[], name: string): string | null {
  const prefix = `${name}=`;
  for (const cookie of cookies) {
    if (cookie.startsWith(prefix)) {
      const raw = cookie.slice(prefix.length, cookie.indexOf(";"));
      return decodeURIComponent(raw);
    }
  }
  return null;
}

function allow(h: Harness, email: string): void {
  h.db
    .insert(allowedEmails)
    .values({
      email: email.toLowerCase(),
      source: "admin",
      createdAt: new Date(T0),
    })
    .run();
}

function url(path: string): string {
  return `${APP_ORIGIN}${path}`;
}

interface StartResult {
  readonly response: Response;
  readonly state: string | null;
}

async function startLogin(
  h: Harness,
  options: { next?: string; ip?: string } = {},
): Promise<StartResult> {
  const target = new URL(url("/auth/google/start"));
  if (options.next !== undefined) {
    target.searchParams.set("next", options.next);
  }
  const response = await h.app.handle(
    new Request(target.toString(), {
      headers: { "x-forwarded-for": options.ip ?? "203.0.113.5" },
    }),
  );
  const cookies = setCookies(response);
  return {
    response,
    state: cookieValue(cookies, "__Host-mt_oauth"),
  };
}

interface FinishOptions {
  email?: string;
  sub?: string;
  emailVerified?: boolean;
  cookieState?: string | null;
  ip?: string;
  code?: string;
}

async function finishLogin(
  h: Harness,
  state: string | null,
  options: FinishOptions = {},
): Promise<Response> {
  const email = options.email ?? "rider@example.com";
  h.verifier.claims = {
    sub: options.sub ?? `sub-${email}`,
    email,
    emailVerified: options.emailVerified ?? true,
    name: "Rider",
    pictureUrl: null,
  };

  const target = new URL(url("/auth/google/callback"));
  target.searchParams.set("code", options.code ?? "auth-code");
  if (state !== null) {
    target.searchParams.set("state", state);
  }
  const cookieState =
    options.cookieState === undefined ? state : options.cookieState;

  const headers = new Headers({
    "x-forwarded-for": options.ip ?? "203.0.113.5",
  });
  if (cookieState !== null) {
    headers.set(
      "cookie",
      `__Host-mt_oauth=${encodeURIComponent(cookieState)}`,
    );
  }

  return h.app.handle(new Request(target.toString(), { headers }));
}

interface LoginResult {
  readonly response: Response;
  readonly state: string | null;
  readonly cookie: string | null;
  readonly sessionCookie: string | null;
}

async function login(
  h: Harness,
  email: string,
  options: Omit<FinishOptions, "email"> = {},
): Promise<LoginResult> {
  const start = await startLogin(h);
  const response = await finishLogin(h, start.state, { ...options, email });
  const sessionCookie = cookieValue(
    setCookies(response),
    "__Host-mt_session",
  );
  return {
    response,
    state: start.state,
    sessionCookie,
    cookie:
      sessionCookie === null
        ? null
        : `__Host-mt_session=${encodeURIComponent(sessionCookie)}`,
  };
}

function getWithSession(
  h: Harness,
  path: string,
  cookie: string | null,
): Promise<Response> {
  const headers = new Headers({ "x-forwarded-for": "203.0.113.5" });
  if (cookie !== null) {
    headers.set("cookie", cookie);
  }
  return h.app.handle(new Request(url(path), { headers }));
}

function mutate(
  h: Harness,
  path: string,
  options: {
    method: string;
    cookie?: string | null;
    origin?: string | null;
    body?: unknown;
    ip?: string;
  },
): Promise<Response> {
  const headers = new Headers({
    "x-forwarded-for": options.ip ?? "203.0.113.5",
  });
  if (options.cookie !== undefined && options.cookie !== null) {
    headers.set("cookie", options.cookie);
  }
  if (options.origin !== null) {
    headers.set("origin", options.origin ?? APP_ORIGIN);
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  return h.app.handle(
    new Request(url(path), {
      method: options.method,
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as ApiErrorBody;
  return body.error.code;
}

describe("Google OAuth login", () => {
  test("happy path creates a user and a hardened session cookie", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");

      expect(result.response.status).toBe(302);
      expect(result.response.headers.get("location")).toBe(
        url("/rooms"),
      );
      expect(result.response.headers.get("x-request-id")).not.toBeNull();
      expect(result.sessionCookie).not.toBeNull();

      const sessionSetCookie = setCookies(result.response).find((cookie) =>
        cookie.startsWith("__Host-mt_session="),
      );
      expect(sessionSetCookie).toBeDefined();
      expect(sessionSetCookie).toContain("HttpOnly");
      expect(sessionSetCookie).toContain("Secure");
      expect(sessionSetCookie).toContain("SameSite=Lax");
      expect(sessionSetCookie).toContain("Path=/");

      const userRows = h.db.select().from(users).all();
      expect(userRows).toHaveLength(1);
      expect(userRows[0]?.email).toBe("rider@example.com");
      expect(userRows[0]?.isAdmin).toBe(false);
      expect(h.db.select().from(sessions).all()).toHaveLength(1);
      // The single-use state row is gone.
      expect(h.db.select().from(oauthStates).all()).toHaveLength(0);
      // The exchange used PKCE with the verifier stored at start.
      expect(h.google.exchanges).toHaveLength(1);
      expect(h.google.exchanges[0]?.codeVerifier.length).toBeGreaterThan(20);

      const me = await getWithSession(h, "/me", result.cookie);
      expect(me.status).toBe(200);
      const body = (await me.json()) as MeResponse;
      expect(body.user).toMatchObject({
        email: "rider@example.com",
        isAdmin: false,
      });
      expect(body.session.expiresAt).toBe(
        new Date(T0 + SESSION_SLIDING_TTL_MS).toISOString(),
      );
      expect(body.session.absoluteExpiresAt).toBe(
        new Date(T0 + SESSION_ABSOLUTE_TTL_MS).toISOString(),
      );
      // Every response carries the request id, including plugin routes.
      expect(me.headers.get("x-request-id")).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("a non-allowlisted email change on a known sub revokes its sessions", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const first = await login(h, "rider@example.com");
      expect(first.cookie).not.toBeNull();

      const next = await startLogin(h);
      const changed = await finishLogin(h, next.state, {
        email: "new-address@example.com",
        sub: "sub-rider@example.com",
      });
      expect(changed.headers.get("location")).toBe(
        url("/login?error=not_allowed"),
      );
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      const row = h.db.select().from(users).all()[0];
      expect(row?.email).toBe("new-address@example.com");

      const oldSession = await getWithSession(h, "/me", first.cookie);
      expect(oldSession.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });

  test("a non-allowlisted email gets no user row and no session", async () => {
    const h = createHarness();
    try {
      const result = await login(h, "stranger@example.com");

      expect(result.response.status).toBe(302);
      expect(result.response.headers.get("location")).toBe(
        url("/login?error=not_allowed"),
      );
      expect(result.sessionCookie).toBeNull();
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);

      const audit = h.db.select().from(auditEntries).all();
      expect(audit).toHaveLength(1);
      expect(audit[0]?.action).toBe("auth.denied");
      // The audit target is a hash, never the plain email.
      expect(audit[0]?.targetId).not.toContain("stranger");
    } finally {
      h.cleanup();
    }
  });

  test("an unverified email is treated as not allowed", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com", {
        emailVerified: false,
      });

      expect(result.response.headers.get("location")).toBe(
        url("/login?error=email_unverified"),
      );
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("rejects a reused state and a cookie/state mismatch", async () => {    const h = createHarness();
    try {
      allow(h, "rider@example.com");

      const first = await startLogin(h);
      const mismatch = await finishLogin(h, first.state, {
        cookieState: "different-state",
      });
      expect(mismatch.headers.get("location")).toBe(
        url("/login?error=state_mismatch"),
      );
      // The row was consumed even on mismatch, so the real callback also fails.
      const replay = await finishLogin(h, first.state);
      expect(replay.headers.get("location")).toBe(
        url("/login?error=state_mismatch"),
      );

      const second = await startLogin(h);
      const success = await finishLogin(h, second.state);
      expect(success.status).toBe(302);
      expect(success.headers.get("location")).toBe(url("/rooms"));
      const third = await finishLogin(h, second.state);
      expect(third.headers.get("location")).toBe(
        url("/login?error=state_mismatch"),
      );
    } finally {
      h.cleanup();
    }
  });

  test("honours a local next path and rejects an open redirect", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const good = await startLogin(h, { next: "/admin" });
      const goodCallback = await finishLogin(h, good.state);
      expect(goodCallback.headers.get("location")).toBe(url("/admin"));

      const evil = await startLogin(h, { next: "//evil.example" });
      const evilCallback = await finishLogin(h, evil.state);
      expect(evilCallback.headers.get("location")).toBe(url("/rooms"));
    } finally {
      h.cleanup();
    }
  });
});

describe("session lifecycle", () => {
  test("sliding renewal writes at most once per hour", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");

      h.clock.advance(2 * 60 * 60 * 1_000);
      const renewed = await getWithSession(h, "/me", result.cookie);
      expect(renewed.status).toBe(200);
      const refreshed = cookieValue(
        setCookies(renewed),
        "__Host-mt_session",
      );
      expect(refreshed).not.toBeNull();

      const session = h.db.select().from(sessions).all()[0];
      expect(session?.lastSeenAt.getTime()).toBe(h.clock.now());

      const immediate = await getWithSession(h, "/me", result.cookie);
      expect(immediate.status).toBe(200);
      expect(
        cookieValue(setCookies(immediate), "__Host-mt_session"),
      ).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("expires after 30 idle days and after the 90-day absolute cap", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const idle = await login(h, "rider@example.com");
      h.clock.advance(SESSION_SLIDING_TTL_MS + 1);
      const expired = await getWithSession(h, "/me", idle.cookie);
      expect(expired.status).toBe(401);
      expect(await errorCode(expired)).toBe("UNAUTHENTICATED");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);

      const absolute = await login(h, "rider@example.com");
      h.clock.advance(SESSION_ABSOLUTE_TTL_MS + 1);
      const capped = await getWithSession(h, "/me", absolute.cookie);
      expect(capped.status).toBe(401);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("logout deletes the session row", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const response = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: result.cookie,
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("x-request-id")).not.toBeNull();
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      const after = await getWithSession(h, "/me", result.cookie);
      expect(after.status).toBe(401);
      const cleared = setCookies(after).find((cookie) =>
        cookie.startsWith("__Host-mt_session="),
      );
      expect(cleared).toContain("Max-Age=0");
    } finally {
      h.cleanup();
    }
  });

  test("a revoked allowlist row kills the session on the next request", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      h.db
        .delete(allowedEmails)
        .where(eq(allowedEmails.email, "rider@example.com"))
        .run();

      const me = await getWithSession(h, "/me", result.cookie);
      expect(me.status).toBe(403);
      expect(await errorCode(me)).toBe("NOT_ALLOWED");
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("CSRF and rate limits", () => {
  test("rejects mutating requests without a matching Origin", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");

      const missing = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: result.cookie,
        origin: null,
      });
      expect(missing.status).toBe(403);
      expect(await errorCode(missing)).toBe("CSRF_ORIGIN_MISMATCH");

      const foreign = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: result.cookie,
        origin: "https://evil.example",
      });
      expect(foreign.status).toBe(403);
      expect(await errorCode(foreign)).toBe("CSRF_ORIGIN_MISMATCH");

      const sameOrigin = await mutate(h, "/auth/logout", {
        method: "POST",
        cookie: result.cookie,
      });
      expect(sameOrigin.status).toBe(204);
    } finally {
      h.cleanup();
    }
  });

  test("rate limits auth start per IP with Retry-After", async () => {
    const h = createHarness();
    try {
      for (let index = 0; index < 10; index += 1) {
        const started = await startLogin(h, { ip: "198.51.100.7" });
        expect(started.response.status).toBe(302);
      }

      const limited = await startLogin(h, { ip: "198.51.100.7" });
      expect(limited.response.status).toBe(429);
      expect(limited.response.headers.get("retry-after")).not.toBeNull();
      expect(await errorCode(limited.response)).toBe("RATE_LIMITED");

      const otherIp = await startLogin(h, { ip: "198.51.100.8" });
      expect(otherIp.response.status).toBe(302);
    } finally {
      h.cleanup();
    }
  });
});

describe("admin surface", () => {
  test("members are refused while the admin can read the allowlist", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com");
      const denied = await getWithSession(
        h,
        "/admin/allowlist",
        member.cookie,
      );
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe("FORBIDDEN");

      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      expect(admin.cookie).not.toBeNull();
      const allowed = await getWithSession(
        h,
        "/admin/allowlist",
        admin.cookie,
      );
      expect(allowed.status).toBe(200);
      const entries = (await allowed.json()) as AdminAllowlistEntry[];
      expect(entries.map((entry) => entry.email)).toContain(ADMIN_EMAIL);
    } finally {
      h.cleanup();
    }
  });

  test("add and remove allowed emails are audited and revoked fully", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const rider = await login(h, "rider@example.com");

      const added = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin.cookie,
        body: { email: "  New@Example.com " },
      });
      expect(added.status).toBe(201);
      const entry = (await added.json()) as AdminAllowlistEntry;
      expect(entry.email).toBe("new@example.com");
      expect(entry.source).toBe("admin");

      const duplicate = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin.cookie,
        body: { email: "new@example.com" },
      });
      expect(duplicate.status).toBe(409);
      expect(await errorCode(duplicate)).toBe("CONFLICT");

      const removed = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: admin.cookie },
      );
      expect(removed.status).toBe(204);
      expect(
        h.db
          .select()
          .from(allowedEmails)
          .where(eq(allowedEmails.email, "rider@example.com"))
          .all(),
      ).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(1);
      expect(h.revocation.targets).toHaveLength(1);
      expect(h.revocation.targets[0]?.email).toBe("rider@example.com");

      const riderMe = await getWithSession(h, "/me", rider.cookie);
      // The allowlist removal deleted the session row too, so the next request
      // is unauthenticated rather than merely not-allowed (design §6.3).
      expect(riderMe.status).toBe(401);

      const adminMayRemoveOwnRow = await mutate(
        h,
        `/admin/allowlist/${encodeURIComponent(ADMIN_EMAIL)}`,
        { method: "DELETE", cookie: admin.cookie },
      );
      expect(adminMayRemoveOwnRow.status).toBe(403);
      const body = (await adminMayRemoveOwnRow.json()) as ApiErrorBody;
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.details?.[0]?.message).toBe("CANNOT_REMOVE_ADMIN");

      const actions = h.db
        .select()
        .from(auditEntries)
        .all()
        .map((row) => row.action)
        .sort();
      expect(actions).toEqual(["allowlist.add", "allowlist.remove"]);
    } finally {
      h.cleanup();
    }
  });

  test("lists users and revokes a user's sessions", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      await login(h, "rider@example.com");

      const listed = await getWithSession(h, "/admin/users", admin.cookie);
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as Array<{
        id: string;
        email: string;
        sessionCount: number;
      }>;
      expect(body).toHaveLength(2);
      const rider = body.find((entry) => entry.email === "rider@example.com");
      expect(rider?.sessionCount).toBe(1);

      const revoked = await mutate(
        h,
        `/admin/users/${encodeURIComponent(rider?.id ?? "")}/revoke`,
        { method: "POST", cookie: admin.cookie },
      );
      expect(revoked.status).toBe(204);
      expect(h.revocation.targets[0]?.userId).toBe(rider?.id);
      const userSessions = h.db
        .select()
        .from(sessions)
        .where(eq(sessions.userId, rider?.id ?? ""))
        .all();
      expect(userSessions).toHaveLength(0);
      expect(
        h.db
          .select()
          .from(auditEntries)
          .all()
          .some((row) => row.action === "user.revoke"),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("a member cannot mutate the allowlist", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const member = await login(h, "rider@example.com");
      const response = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: member.cookie,
        body: { email: "friend@example.com" },
      });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("FORBIDDEN");
      expect(
        h.db
          .select()
          .from(allowedEmails)
          .where(eq(allowedEmails.email, "friend@example.com"))
          .all(),
      ).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
