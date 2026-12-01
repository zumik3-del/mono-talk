import { describe, expect, test } from "bun:test";
import type { RoomSummary } from "@mono-talk/shared";
import { LIVEKIT_WEBHOOK_PATH } from "../src/rooms";
import type { LiveKitService } from "../src/rooms/livekit";
import { withRemoveParticipantDeadline } from "../src/rooms/livekit";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  disallow,
  errorCode,
  getWithSession,
  login,
} from "./support/auth";
import {
  FakeLiveKit,
  FakeWebhookVerifier,
  HangingLiveKit,
  createRoomAs,
  joinAs,
  memberRow,
  postWebhook,
  seedUser,
  signWebhookBody,
  userByName,
  webhookBody,
  webhookEventCount,
} from "./support/rooms";

const API_KEY = "test-livekit-key";
const API_SECRET = "test-livekit-secret-0123456789abcdef";

interface HookSetup {
  readonly livekit: FakeLiveKit;
  readonly verifier: FakeWebhookVerifier;
  readonly h: ReturnType<typeof createHarness>;
  readonly adminCookie: string;
  readonly memberCookie: string;
  readonly memberId: string;
  readonly roomId: string;
}

async function setupFakeHook(
  verifier = new FakeWebhookVerifier(),
  options: {
    /** The fake the app ejects through; defaults to a healthy one. */
    readonly livekit?: FakeLiveKit;
    /** A bounded wrapper over `livekit`; the app uses it when given. */
    readonly bound?: LiveKitService;
  } = {},
): Promise<HookSetup> {
  const livekit = options.livekit ?? new FakeLiveKit();
  const h = createHarness({
    rooms: { livekit: options.bound ?? livekit, webhookVerifier: verifier },
    csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
  });
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  const member = await login(h, "rider@example.com", { sub: "sub-rider" });
  if (admin.cookie === null || member.cookie === null) {
    throw new Error("both logins must succeed");
  }
  const row = userByName(h, "rider@example.com");
  if (row === undefined) {
    throw new Error("member row must exist after login");
  }
  const room = await createRoomAs(h, admin.cookie, "Ride");
  const joined = await joinAs(h, member.cookie, room.id);
  if (joined.status !== 200) {
    throw new Error(`member join failed: ${joined.status}`);
  }
  return {
    livekit,
    verifier,
    h,
    adminCookie: admin.cookie,
    memberCookie: member.cookie,
    memberId: row.id,
    roomId: room.id,
  };
}

describe("LiveKit webhook signature", () => {
  test("a correctly signed body is accepted and a duplicate event id is a no-op", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({
      rooms: { livekit },
      livekitEnv: {
        url: "ws://livekit.invalid:7880",
        apiKey: API_KEY,
        apiSecret: API_SECRET,
      },
      csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
    });
    try {
      const body = webhookBody({
        id: "evt-signed-1",
        type: "participant_joined",
        roomId: "room-signed",
        identity: "stranger-signed",
      });
      const authorization = await signWebhookBody(
        body,
        API_KEY,
        API_SECRET,
      );

      const first = await postWebhook(h, body, authorization);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ ok: true, duplicate: false });
      expect(webhookEventCount(h)).toBe(1);
      // The unknown identity is ejected exactly once.
      expect(livekit.removed).toEqual([
        { roomId: "room-signed", identity: "stranger-signed" },
      ]);

      const duplicate = await postWebhook(h, body, authorization);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual({ ok: true, duplicate: true });
      expect(webhookEventCount(h)).toBe(1);
      expect(livekit.removed).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("missing, forged, tampered and expired signatures are rejected with 401", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({
      rooms: { livekit },
      livekitEnv: {
        url: "ws://livekit.invalid:7880",
        apiKey: API_KEY,
        apiSecret: API_SECRET,
      },
      csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
    });
    try {
      const body = webhookBody({ id: "evt-bad-1", type: "track_published" });

      const missing = await postWebhook(h, body, null);
      expect(missing.status).toBe(401);
      expect(await errorCode(missing)).toBe("UNAUTHENTICATED");

      const forged = await postWebhook(
        h,
        body,
        await signWebhookBody(body, API_KEY, `${API_SECRET}-forged`),
      );
      expect(forged.status).toBe(401);
      expect(await errorCode(forged)).toBe("UNAUTHENTICATED");

      // A valid signature for a different body must not validate this one.
      const tamperedBody = webhookBody({
        id: "evt-bad-2",
        type: "track_published",
      });
      const tampered = await postWebhook(
        h,
        tamperedBody,
        await signWebhookBody(body, API_KEY, API_SECRET),
      );
      expect(tampered.status).toBe(401);
      expect(await errorCode(tampered)).toBe("UNAUTHENTICATED");

      const expired = await postWebhook(
        h,
        body,
        await signWebhookBody(body, API_KEY, API_SECRET, { ttlSeconds: -60 }),
      );
      expect(expired.status).toBe(401);
      expect(await errorCode(expired)).toBe("UNAUTHENTICATED");

      expect(webhookEventCount(h)).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("LiveKit webhook events", () => {
  test("a fake verifier rejects forged and expired tokens", async () => {
    const verifier = new FakeWebhookVerifier();
    verifier.accepted = new Set(["Bearer valid-webhook-token"]);
    verifier.expired.add("Bearer expired-webhook-token");
    const { h } = await setupFakeHook(verifier);
    try {
      const body = webhookBody({ id: "evt-fake-verify", type: "track_published" });

      for (const authorization of [
        null,
        "Bearer forged-webhook-token",
        "Bearer expired-webhook-token",
      ]) {
        const response = await postWebhook(h, body, authorization);
        expect(response.status).toBe(401);
        expect(await errorCode(response)).toBe("UNAUTHENTICATED");
      }
      expect(webhookEventCount(h)).toBe(0);

      const accepted = await postWebhook(
        h,
        body,
        "Bearer valid-webhook-token",
      );
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ ok: true, duplicate: false });
    } finally {
      h.cleanup();
    }
  });

  test("participant_joined for a non-allowlisted user ejects them once", async () => {
    const verifier = new FakeWebhookVerifier();
    const { h, livekit, memberId, roomId, adminCookie } =
      await setupFakeHook(verifier);
    try {
      const listedAfterJoin = livekit.listed.length;

      // Remove the allowlist row directly so the webhook backstop, not the
      // admin revocation hook, is responsible for the ejection (design §3.4).
      disallow(h, "rider@example.com");
      verifier.event = {
        id: "evt-joined-1",
        type: "participant_joined",
        roomId,
        participantIdentity: memberId,
        participantCount: null,
      };
      h.clock.advance(2_000);

      const body = webhookBody({ id: "evt-joined-1", type: "participant_joined" });
      const response = await postWebhook(h, body, "Bearer webhook");
      expect(response.status).toBe(200);
      expect(livekit.removed).toEqual([{ roomId, identity: memberId }]);
      expect(memberRow(h, roomId, memberId)?.lastSeenAt?.getTime()).toBe(
        h.clock.now(),
      );

      // The webhook adjusted the warm occupancy cache instead of re-listing.
      const summary = (
        await (
          await getWithSession(h, "/rooms", adminCookie)
        ).json()
      ) as RoomSummary[];
      expect(summary[0]?.activeCount).toBe(1);
      expect(livekit.listed).toHaveLength(listedAfterJoin);
      expect(webhookEventCount(h)).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("room_finished drops the occupancy cache and stamps last_seen", async () => {
    const verifier = new FakeWebhookVerifier();
    const { h, livekit, memberId, roomId, adminCookie } =
      await setupFakeHook(verifier);
    try {
      const listedAfterJoin = livekit.listed.length;

      h.clock.advance(1_500);
      verifier.event = {
        id: "evt-finished-1",
        type: "room_finished",
        roomId,
        participantIdentity: null,
        participantCount: null,
      };
      const body = webhookBody({ id: "evt-finished-1", type: "room_finished" });
      const response = await postWebhook(h, body, "Bearer webhook");
      expect(response.status).toBe(200);

      expect(memberRow(h, roomId, memberId)?.lastSeenAt?.getTime()).toBe(
        h.clock.now(),
      );
      // The next list read cannot use a stale cached count after close.
      await getWithSession(h, "/rooms", adminCookie);
      expect(livekit.listed).toHaveLength(listedAfterJoin + 1);
    } finally {
      h.cleanup();
    }
  });

  test("participant_joined for an unknown identity still ejects the stray participant", async () => {
    const verifier = new FakeWebhookVerifier();
    const { h, livekit, roomId } = await setupFakeHook(verifier);
    try {
      const strangerId = seedUser(h, {
        id: "stranger-1",
        email: "stranger@example.com",
      });
      verifier.event = {
        id: "evt-stranger-1",
        type: "participant_joined",
        roomId,
        participantIdentity: strangerId,
        participantCount: null,
      };
      const body = webhookBody({
        id: "evt-stranger-1",
        type: "participant_joined",
      });
      const response = await postWebhook(h, body, "Bearer webhook");
      expect(response.status).toBe(200);
      expect(livekit.removed).toEqual([
        { roomId, identity: strangerId },
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("the allowlist backstop ejects under the same per-call deadline", async () => {
    // A hung LiveKit: only the shared boundary deadline ends the ejection, so
    // the webhook still answers instead of hanging on RemoveParticipant.
    const hanging = new HangingLiveKit();
    const backstopTimeoutMs = 20;
    const verifier = new FakeWebhookVerifier();
    const { h, memberId, roomId } = await setupFakeHook(verifier, {
      livekit: hanging,
      bound: withRemoveParticipantDeadline(hanging, backstopTimeoutMs),
    });
    try {
      disallow(h, "rider@example.com");
      verifier.event = {
        id: "evt-hung-1",
        type: "participant_joined",
        roomId,
        participantIdentity: memberId,
        participantCount: null,
      };
      const body = webhookBody({ id: "evt-hung-1", type: "participant_joined" });

      const started = performance.now();
      const response = await postWebhook(h, body, "Bearer webhook");
      const elapsed = performance.now() - started;

      expect(response.status).toBe(200);
      // Same bounded retry as the revocation hook: 3 deadline hits, 1 s apart.
      expect(hanging.attempts).toBe(3);
      expect(hanging.removed).toEqual([
        { roomId, identity: memberId },
        { roomId, identity: memberId },
        { roomId, identity: memberId },
      ]);
      expect(elapsed).toBeLessThan(3 * backstopTimeoutMs + 3_000);
      expect(webhookEventCount(h)).toBe(1);
    } finally {
      h.cleanup();
    }
  });
});
