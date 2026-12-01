import { describe, expect, test } from "bun:test";
import {
  OCCUPANCY_CACHE_TTL_MS,
  type RoomSummary,
} from "@mono-talk/shared";
import { LIVEKIT_WEBHOOK_PATH } from "../src/rooms";
import { OccupancyCache } from "../src/rooms/occupancy";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  getWithSession,
  login,
} from "./support/auth";
import {
  FakeLiveKit,
  FakeWebhookVerifier,
  createRoomAs,
  postWebhook,
  webhookBody,
} from "./support/rooms";

const T0 = 1_000_000;

describe("OccupancyCache TTL rule", () => {
  test("an adjustment after expiry does not revive the expired entry", () => {
    const cache = new OccupancyCache();
    cache.set("room-1", 3, T0);

    const afterExpiry = T0 + OCCUPANCY_CACHE_TTL_MS + 1;
    cache.adjust("room-1", -1, afterExpiry);

    // Only a fresh LiveKit read may reset the staleness clock.
    expect(cache.peek("room-1", afterExpiry, OCCUPANCY_CACHE_TTL_MS)).toBeNull();
    expect(
      cache.peek("room-1", afterExpiry + 1_000, OCCUPANCY_CACHE_TTL_MS),
    ).toBeNull();
  });

  test("an adjustment keeps the snapshot age so the TTL still runs from the read", () => {
    const cache = new OccupancyCache();
    cache.set("room-1", 2, T0);

    // A webhook delta late in the window changes the count but not the age.
    const late = T0 + OCCUPANCY_CACHE_TTL_MS - 1;
    cache.adjust("room-1", 1, late);
    expect(cache.peek("room-1", late, OCCUPANCY_CACHE_TTL_MS)).toBe(3);

    const expired = T0 + OCCUPANCY_CACHE_TTL_MS + 1;
    expect(cache.peek("room-1", expired, OCCUPANCY_CACHE_TTL_MS)).toBeNull();
  });

  test("an adjustment without a cached snapshot keeps the room unknown", () => {
    const cache = new OccupancyCache();

    cache.adjust("room-1", 1, T0);

    expect(cache.peek("room-1", T0, OCCUPANCY_CACHE_TTL_MS)).toBeNull();
  });

  test("an adjustment cannot drive a count below zero", () => {
    const cache = new OccupancyCache();
    cache.set("room-1", 1, T0);

    cache.adjust("room-1", -5, T0 + 1);

    expect(cache.peek("room-1", T0 + 1, OCCUPANCY_CACHE_TTL_MS)).toBe(0);
  });

  test("a fresh LiveKit read is the only thing that restarts the TTL", () => {
    const cache = new OccupancyCache();
    cache.set("room-1", 1, T0);

    const expired = T0 + OCCUPANCY_CACHE_TTL_MS + 1;
    expect(cache.peek("room-1", expired, OCCUPANCY_CACHE_TTL_MS)).toBeNull();

    cache.set("room-1", 4, expired);
    expect(cache.peek("room-1", expired, OCCUPANCY_CACHE_TTL_MS)).toBe(4);
  });
});

describe("webhook adjustments and the occupancy TTL", () => {
  test("a webhook delta after the TTL does not serve a stale count", async () => {
    const livekit = new FakeLiveKit();
    const webhookVerifier = new FakeWebhookVerifier();
    const h = createHarness({
      rooms: { livekit, webhookVerifier },
      csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
    });
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("admin login must succeed");
      }
      const room = await createRoomAs(h, admin.cookie, "Ride");

      livekit.participants = [
        { identity: "a", name: "A", metadata: null },
        { identity: "b", name: "B", metadata: null },
      ];
      const first = await readRooms(h, admin.cookie);
      expect(first[0]?.activeCount).toBe(2);
      expect(livekit.listed).toHaveLength(1);

      // The snapshot ages out; a participant_left delta arrives afterwards.
      h.clock.advance(OCCUPANCY_CACHE_TTL_MS + 1);
      webhookVerifier.event = {
        id: "evt-left-1",
        type: "participant_left",
        roomId: room.id,
        participantIdentity: "b",
        participantCount: null,
      };
      const webhook = await postWebhook(
        h,
        webhookBody({
          id: "evt-left-1",
          type: "participant_left",
          roomId: room.id,
          identity: "b",
        }),
        "Bearer webhook",
      );
      expect(webhook.status).toBe(200);

      // LiveKit is the truth by now (both participants are gone).
      livekit.participants = [];
      const listedAfterWebhook = livekit.listed.length;

      const next = await readRooms(h, admin.cookie);
      // The delta must not have refreshed the expired snapshot: the read goes
      // back to LiveKit and reports its count, not the adjusted cached one.
      expect(livekit.listed).toHaveLength(listedAfterWebhook + 1);
      expect(next[0]?.activeCount).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

async function readRooms(
  h: ReturnType<typeof createHarness>,
  cookie: string,
): Promise<RoomSummary[]> {
  const response = await getWithSession(h, "/rooms", cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as RoomSummary[];
}
