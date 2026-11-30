import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OAUTH_STATE_TTL_MS } from "@mono-talk/shared";
import { createApp } from "../src/app";
import {
  createGoogleOAuthClient,
  type GoogleCodeExchangeRequest,
} from "../src/auth/google";
import { loadConfig } from "../src/config";
import { silentLogger } from "../src/logging";
import { oauthStates, sessions, users } from "../src/db/schema";
import { createMigratedDatabase } from "./support/database";
import {
  APP_ORIGIN,
  TEST_IP,
  allow,
  cookieValue,
  createHarness,
  errorCode,
  finishLogin,
  login,
  setCookies,
  startLogin,
} from "./support/auth";

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function oauthSetCookie(response: Response): string | undefined {
  return setCookies(response).find((cookie) =>
    cookie.startsWith("__Host-mt_oauth="),
  );
}

/** Starts a login with an already-encoded query tail; for hostile `next`. */
async function startWithRawQuery(
  h: ReturnType<typeof createHarness>,
  query: string,
  ip: string = TEST_IP,
): Promise<{ response: Response; state: string | null }> {
  const response = await h.app.handle(
    new Request(`${h.config.appOrigin}/auth/google/start?${query}`, {
      headers: { "x-forwarded-for": ip },
    }),
  );
  return {
    response,
    state: cookieValue(setCookies(response), "__Host-mt_oauth"),
  };
}

describe("OAuth start and callback", () => {
  test("start redirects to Google with state, PKCE S256 and a hardened cookie", async () => {
    const h = createHarness();
    try {
      const started = await startLogin(h);
      expect(started.response.status).toBe(302);
      const location = new URL(
        started.response.headers.get("location") ?? "about:blank",
      );
      expect(location.origin).toBe("https://accounts.google.com");
      const state = location.searchParams.get("state");
      expect(state).not.toBeNull();
      expect(state).toBe(started.state);
      expect(location.searchParams.get("redirect_uri")).toBe(
        `${h.config.appOrigin}/api/auth/google/callback`,
      );

      const row = h.db.select().from(oauthStates).all();
      expect(row).toHaveLength(1);
      // The challenge in the URL is the hash of the verifier stored server-side.
      expect(location.searchParams.get("code_challenge")).toBe(
        pkceChallenge(row[0]?.codeVerifier ?? ""),
      );
      // The verifier, a secret, never leaves the server.
      expect(location.toString()).not.toContain(
        row[0]?.codeVerifier ?? "missing",
      );

      const cookie = oauthSetCookie(started.response);
      expect(cookie).toBeDefined();
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain(
        `Max-Age=${Math.floor(OAUTH_STATE_TTL_MS / 1_000)}`,
      );
      expect(cookie).not.toContain("Domain=");
    } finally {
      h.cleanup();
    }
  });

  test("start returns 503 and stores no state when Google is not configured", async () => {
    const temp = createMigratedDatabase();
    try {
      const app = createApp({
        version: "test",
        uptime: () => 0,
        database: temp.handle,
        config: loadConfig({ APP_ORIGIN }),
        auth: { logger: silentLogger },
      });
      const response = await app.handle(
        new Request(`${APP_ORIGIN}/auth/google/start`, {
          headers: { "x-forwarded-for": TEST_IP },
        }),
      );
      expect(response.status).toBe(503);
      expect(await errorCode(response)).toBe("UPSTREAM_UNAVAILABLE");
      expect(temp.handle.db.select().from(oauthStates).all()).toHaveLength(0);
    } finally {
      temp.cleanup();
    }
  });

  test("state expires after ten minutes and is consumed", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const started = await startLogin(h);
      h.clock.advance(OAUTH_STATE_TTL_MS + 1);

      const expired = await finishLogin(h, started.state);
      expect(expired.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
      expect(expired.status).toBe(302);
      expect(h.db.select().from(oauthStates).all()).toHaveLength(0);
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.google.exchanges).toHaveLength(0);
      expect(oauthSetCookie(expired)).toContain("Max-Age=0");
    } finally {
      h.cleanup();
    }
  });

  test("state is still valid exactly at the TTL boundary", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const started = await startLogin(h);
      h.clock.advance(OAUTH_STATE_TTL_MS);
      const response = await finishLogin(h, started.state);
      expect(response.headers.get("location")).toBe(
        `${h.config.appOrigin}/rooms`,
      );
    } finally {
      h.cleanup();
    }
  });

  test("a provider error redirects with the reason and consumes the state", async () => {
    const h = createHarness();
    try {
      const started = await startLogin(h);
      const denied = await finishLogin(h, started.state, {
        error: "access_denied",
        code: null,
      });
      expect(denied.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=access_denied`,
      );
      expect(h.db.select().from(oauthStates).all()).toHaveLength(0);
      expect(h.google.exchanges).toHaveLength(0);
      expect(oauthSetCookie(denied)).toContain("Max-Age=0");

      // Even the "right" callback for that state cannot be replayed.
      const replay = await finishLogin(h, started.state);
      expect(replay.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
    } finally {
      h.cleanup();
    }
  });

  test("an unknown provider error maps to upstream_error and consumes the state", async () => {
    const h = createHarness();
    try {
      const started = await startLogin(h);
      const failed = await finishLogin(h, started.state, {
        error: "server_error",
        code: null,
      });
      expect(failed.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=upstream_error`,
      );
      expect(h.db.select().from(oauthStates).all()).toHaveLength(0);
      expect(h.google.exchanges).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("cookie/state mismatch variants all fail closed and consume the row", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");

      const noCookie = await startLogin(h);
      const missingCookie = await finishLogin(h, noCookie.state, {
        cookieState: null,
      });
      expect(missingCookie.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
      expect(h.db.select().from(oauthStates).all()).toHaveLength(0);

      const noState = await startLogin(h);
      const missingParam = await finishLogin(h, null, {
        cookieState: noState.state,
      });
      expect(missingParam.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
      // No state param means no row to consume, but the cookie is cleared.
      expect(oauthSetCookie(missingParam)).toContain("Max-Age=0");

      const differentCookie = await startLogin(h);
      const mismatch = await finishLogin(h, differentCookie.state, {
        cookieState: "attacker-chosen-state",
      });
      expect(mismatch.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
      // Only the row whose state was never sent as a parameter survives.
      const remaining = h.db.select().from(oauthStates).all();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.state).toBe(noState.state ?? "missing");
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("an unknown state is rejected without touching the database", async () => {
    const h = createHarness();
    try {
      await startLogin(h);
      const response = await finishLogin(h, "unknown-state", {
        cookieState: "unknown-state",
      });
      expect(response.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=state_mismatch`,
      );
      // The legitimate state row is untouched because the param did not match.
      expect(h.db.select().from(oauthStates).all()).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("never redirects off-origin from next", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const hostile = [
        "https://evil.example/x",
        "//evil.example",
        "///evil.example",
        "http:/evil.example",
        "javascript:alert(1)",
        " /spaces",
        "",
        "/\\evil.example",
      ];
      let index = 0;
      for (const next of hostile) {
        const ip = `198.51.100.${(index += 1) + 10}`;
        const started = await startLogin(h, { next, ip });
        const response = await finishLogin(h, started.state, { ip });
        expect(response.headers.get("location")).toBe(
          `${h.config.appOrigin}/rooms`,
        );
      }

      // Percent-encoded variants are decoded by the URL parser before the check.
      for (const raw of [
        "next=%2F%2Fevil.example",
        "next=%2F%5Cevil.example",
        "next=%2F%0D%0ALocation%3Ahttps%3A%2F%2Fevil.example",
      ]) {
        const ip = `198.51.100.${(index += 1) + 10}`;
        const started = await startWithRawQuery(h, raw, ip);
        const response = await finishLogin(h, started.state, { ip });
        expect(response.headers.get("location")).toBe(
          `${h.config.appOrigin}/rooms`,
        );
      }
    } finally {
      h.cleanup();
    }
  });

  test("keeps a local next path, including a query string", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const started = await startLogin(h, {
        next: "/rooms/abc?tab=chat",
      });
      const response = await finishLogin(h, started.state);
      expect(response.headers.get("location")).toBe(
        `${h.config.appOrigin}/rooms/abc?tab=chat`,
      );
    } finally {
      h.cleanup();
    }
  });

  test("login success swaps the OAuth state cookie for a session cookie", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      const cookies = setCookies(result.response);
      expect(cookies.some((c) => c.startsWith("__Host-mt_session="))).toBe(
        true,
      );
      expect(
        cookies.find((c) => c.startsWith("__Host-mt_oauth=")),
      ).toContain("Max-Age=0");
    } finally {
      h.cleanup();
    }
  });
});

describe("production Google OAuth client", () => {
  test("builds the consent URL with PKCE and never leaks the secret", () => {
    const config = loadConfig({
      GOOGLE_CLIENT_ID: "client-id",
      GOOGLE_CLIENT_SECRET: "client-secret",
    });
    const client = createGoogleOAuthClient(config);
    if (client === null) {
      throw new Error("client is null with configured credentials");
    }
    const url = new URL(
      client.authorizationUrl({
        state: "state-123",
        codeChallenge: "challenge-abc",
        redirectUri: "https://talk.example.com/api/auth/google/callback",
      }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("prompt")).toBe("select_account");
    expect(url.searchParams.get("state")).toBe("state-123");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-abc");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.toString()).not.toContain("client-secret");
  });

  test("exchanges a code for an id_token and surfaces upstream failures", async () => {
    const config = loadConfig({
      GOOGLE_CLIENT_ID: "client-id",
      GOOGLE_CLIENT_SECRET: "client-secret",
    });
    const requests: Array<{ url: string; body: URLSearchParams }> = [];
    let nextResponse = new Response(
      JSON.stringify({ id_token: "signed-token" }),
      { status: 200 },
    );
    const client = createGoogleOAuthClient(
      config,
      (async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        requests.push({
          url:
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          body,
        });
        return nextResponse;
      }) as typeof fetch,
    );
    if (client === null) {
      throw new Error("client is null with configured credentials");
    }

    const exchange: GoogleCodeExchangeRequest = {
      code: "auth-code",
      codeVerifier: "verifier-xyz",
      redirectUri: "https://talk.example.com/api/auth/google/callback",
    };
    expect(await client.exchangeCode(exchange)).toEqual({
      idToken: "signed-token",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const body = requests[0]?.body;
    expect(body?.get("grant_type")).toBe("authorization_code");
    expect(body?.get("code")).toBe("auth-code");
    expect(body?.get("code_verifier")).toBe("verifier-xyz");
    expect(body?.get("client_id")).toBe("client-id");
    expect(body?.get("client_secret")).toBe("client-secret");

    nextResponse = new Response("upstream down", { status: 500 });
    await expect(client.exchangeCode(exchange)).rejects.toThrow(
      "HTTP 500",
    );

    nextResponse = new Response(JSON.stringify({}), { status: 200 });
    await expect(client.exchangeCode(exchange)).rejects.toThrow(
      "no id_token",
    );
  });

  test("returns null without a configured client", () => {
    expect(createGoogleOAuthClient(loadConfig({}))).toBeNull();
  });
});

describe("unconfigured deployment", () => {
  test("a callback when Google is not configured redirects to upstream_error", async () => {
    const temp = createMigratedDatabase();
    try {
      const config = loadConfig({ APP_ORIGIN, NODE_ENV: "test" });
      const app = createApp({
        version: "test",
        uptime: () => 0,
        database: temp.handle,
        config,
        auth: { logger: silentLogger },
      });
      // A state row can only exist if start succeeded, so seed one directly:
      // the point here is that an unconfigured deployment never exchanges.
      temp.handle.db
        .insert(oauthStates)
        .values({
          state: "state-1",
          codeVerifier: "verifier",
          returnTo: null,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
        })
        .run();
      const response = await app.handle(
        new Request(
          `${APP_ORIGIN}/auth/google/callback?code=code&state=state-1`,
          {
            headers: {
              "x-forwarded-for": TEST_IP,
              cookie: "__Host-mt_oauth=state-1",
            },
          },
        ),
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        `${APP_ORIGIN}/login?error=upstream_error`,
      );
    } finally {
      temp.cleanup();
    }
  });
});
