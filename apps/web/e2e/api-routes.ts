import type { Page, Route } from "@playwright/test";
import {
  E2E_IDENTITY,
  E2E_LIVEKIT_URL,
  E2E_ROOM_ID,
  E2E_ROOM_NAME,
  mintLiveKitToken,
} from "./fixtures";

/**
 * Stubs the HTTP API surface the room screens use.
 *
 * Only the API is stubbed: the page still runs the real Vite bundle, the real
 * `apiFetch` client, the real `livekit-client` and the real AudioWorklet, and
 * connects to the real LiveKit server started by globalSetup.
 */

export type JoinMode = "ok" | "full";

/**
 * Join URLs handed to the browser, newest last. The spec asserts they are
 * origin-only, so the browser never receives a pre-built `/rtc` path.
 */
export const joinUrls: string[] = [];

function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function errorEnvelope(code: string): unknown {
  return {
    error: { code, message: code, requestId: "e2e-request" },
  };
}

const ROOM = {
  id: E2E_ROOM_ID,
  name: E2E_ROOM_NAME,
  kind: "event",
  ownerUserId: E2E_IDENTITY,
  memberCount: 1,
  activeCount: 0,
  isMember: true,
  closedAt: null,
};

const USER = {
  id: E2E_IDENTITY,
  email: "rider@example.com",
  name: "E2E Rider",
  pictureUrl: null,
  isAdmin: false,
};

export async function installApiRoutes(
  page: Page,
  joinMode: () => JoinMode,
): Promise<void> {
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace(/^\/api/, "");
      const method = request.method();

    if (method === "GET" && path === "/me") {
      return json(route, 200, {
        user: USER,
        session: {
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          absoluteExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
    }

    if (method === "GET" && path === "/rooms") {
      return json(route, 200, [ROOM]);
    }

    if (method === "POST" && path === "/rooms") {
      return json(route, 201, ROOM);
    }

    if (method === "GET" && path === `/rooms/${E2E_ROOM_ID}`) {
      return json(route, 200, { room: ROOM, participants: [] });
    }

    if (method === "POST" && path === `/rooms/${E2E_ROOM_ID}/join`) {
      if (joinMode() === "full") {
        return json(route, 409, errorEnvelope("ROOM_FULL"));
      }
      const token = mintLiveKitToken(E2E_IDENTITY, USER.name);
      joinUrls.push(E2E_LIVEKIT_URL);
      return json(route, 200, {
        token,
        // Origin only, like the API: livekit-client appends /rtc itself.
        url: E2E_LIVEKIT_URL,
        expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        room: ROOM,
        participants: [],
      });
    }

    if (method === "POST" && path === `/rooms/${E2E_ROOM_ID}/leave`) {
      return route.fulfill({ status: 204 });
    }

    return json(route, 404, errorEnvelope("NOT_FOUND"));
  });
}
