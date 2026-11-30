import { describe, expect, test } from "bun:test";
import { LIVEKIT_WEBHOOK_PATH } from "../src/rooms";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  errorCode,
  login,
  mutate,
} from "./support/auth";
import {
  FakeLiveKit,
  FakeWebhookVerifier,
  auditActions,
  createRoomAs,
  postWebhook,
  userByName,
  webhookBody,
} from "./support/rooms";

const FOREIGN_ORIGIN = "https://evil.example";

async function loginBoth() {
  const livekit = new FakeLiveKit();
  const verifier = new FakeWebhookVerifier();
  verifier.error = new Error("invalid signature");
  const h = createHarness({
    rooms: { livekit, webhookVerifier: verifier },
    csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
  });
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  const member = await login(h, "rider@example.com", { sub: "sub-rider" });
  if (admin.cookie === null || member.cookie === null) {
    throw new Error("both logins must succeed");
  }
  const memberRow = userByName(h, "rider@example.com");
  if (memberRow === undefined) {
    throw new Error("member row must exist after login");
  }
  return {
    h,
    livekit,
    verifier,
    adminCookie: admin.cookie,
    memberCookie: member.cookie,
    memberId: memberRow.id,
  };
}

describe("CSRF exemption for the LiveKit webhook", () => {
  test("the exact webhook path skips the Origin check and reaches the verifier", async () => {
    const { h, verifier } = await loginBoth();
    try {
      const body = webhookBody({ id: "evt-csrf-1", type: "track_published" });
      const response = await postWebhook(h, body, "Bearer whatever");
      // 401 from the webhook's own signature check, not 403 from CSRF.
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("UNAUTHENTICATED");
      expect(verifier.calls).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("without the exemption the same webhook call is a CSRF failure", async () => {
    const livekit = new FakeLiveKit();
    const verifier = new FakeWebhookVerifier();
    const h = createHarness({
      rooms: { livekit, webhookVerifier: verifier },
    });
    try {
      const body = webhookBody({ id: "evt-csrf-2", type: "track_published" });
      const response = await postWebhook(h, body, "Bearer whatever");
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
      expect(verifier.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a prefix exemption does not cover the webhook exact path", async () => {
    const livekit = new FakeLiveKit();
    const verifier = new FakeWebhookVerifier();
    const h = createHarness({
      rooms: { livekit, webhookVerifier: verifier },
      csrfExemptPaths: ["/livekit"],
    });
    try {
      const body = webhookBody({ id: "evt-csrf-3", type: "track_published" });
      const response = await postWebhook(h, body, "Bearer whatever");
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
      expect(verifier.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("every other rooms mutation still requires the exact Origin", async () => {
    const { h, livekit, adminCookie, memberCookie, memberId } =
      await loginBoth();
    try {
      const room = await createRoomAs(h, adminCookie, "Ride");
      const before = {
        audits: auditActions(h).length,
        created: livekit.created.length,
        deleted: livekit.deleted.length,
        removed: livekit.removed.length,
      };

      const routes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: "POST", path: "/rooms", body: { name: "Another" } },
        { method: "POST", path: `/rooms/${room.id}/join` },
        { method: "PATCH", path: `/rooms/${room.id}`, body: { name: "New" } },
        { method: "DELETE", path: `/rooms/${room.id}` },
        {
          method: "DELETE",
          path: `/rooms/${room.id}/members/${memberId}`,
        },
      ];
      for (const route of routes) {
        for (const origin of [null, FOREIGN_ORIGIN]) {
          const response = await mutate(h, route.path, {
            method: route.method,
            cookie: route.method === "POST" && route.path.endsWith("/join")
              ? memberCookie
              : adminCookie,
            origin,
            ...(route.body === undefined ? {} : { body: route.body }),
          });
          expect(response.status).toBe(403);
          expect(await errorCode(response)).toBe("CSRF_ORIGIN_MISMATCH");
        }
      }

      expect(auditActions(h)).toHaveLength(before.audits);
      expect(livekit.created).toHaveLength(before.created);
      expect(livekit.deleted).toHaveLength(before.deleted);
      expect(livekit.removed).toHaveLength(before.removed);
    } finally {
      h.cleanup();
    }
  });
});
