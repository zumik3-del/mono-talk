import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  OCCUPANCY_CACHE_TTL_MS,
  type RoomSummary,
} from "@mono-talk/shared";
import { roomMembers } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  getWithSession,
  login,
  mutate,
} from "./support/auth";
import {
  FakeLiveKit,
  createRoomAs,
  joinAs,
  userByName,
} from "./support/rooms";

async function rooms(h: ReturnType<typeof createHarness>, cookie: string) {
  const response = await getWithSession(h, "/rooms", cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as RoomSummary[];
}

describe("occupancy cache", () => {
  test("a cached count is served for 5 s and then refreshed from LiveKit", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("admin login must succeed");
      }
      const room = await createRoomAs(h, admin.cookie);

      livekit.participants = [
        { identity: "a", name: "A", metadata: null },
        { identity: "b", name: "B", metadata: null },
      ];
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(2);
      expect(livekit.listed).toHaveLength(1);

      // Change the live value but stay inside the TTL: the cache wins.
      livekit.participants = [{ identity: "a", name: "A", metadata: null }];
      h.clock.advance(OCCUPANCY_CACHE_TTL_MS - 1);
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(2);
      expect(livekit.listed).toHaveLength(1);

      // Once older than the TTL, the next read lists participants again.
      h.clock.advance(2);
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(1);
      expect(livekit.listed).toHaveLength(2);
      expect(livekit.listed.at(-1)).toBe(room.id);
    } finally {
      h.cleanup();
    }
  });

  test("join refreshes the cache and kick drops it", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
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
      const room = await createRoomAs(h, admin.cookie);

      livekit.participants = [
        { identity: memberRow.id, name: "Rider", metadata: null },
        { identity: "other", name: "Other", metadata: null },
      ];
      const joined = await joinAs(h, member.cookie, room.id);
      expect(joined.status).toBe(200);
      // Join lists participants and warms the cache for the next list read.
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(2);
      const listedAfterJoin = livekit.listed.length;

      const kicked = await mutate(
        h,
        `/rooms/${room.id}/members/${memberRow.id}`,
        { method: "DELETE", cookie: admin.cookie },
      );
      expect(kicked.status).toBe(204);

      livekit.participants = [{ identity: "other", name: "Other", metadata: null }];
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(1);
      expect(livekit.listed).toHaveLength(listedAfterJoin + 1);
    } finally {
      h.cleanup();
    }
  });

  test("leave stamps last_seen and leaves the cached occupancy intact", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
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
      const room = await createRoomAs(h, admin.cookie);

      livekit.participants = [
        { identity: memberRow.id, name: "Rider", metadata: null },
        { identity: "other", name: "Other", metadata: null },
      ];
      expect((await joinAs(h, member.cookie, room.id)).status).toBe(200);
      const listedAfterJoin = livekit.listed.length;

      h.clock.advance(1_000);
      const left = await mutate(h, `/rooms/${room.id}/leave`, {
        method: "POST",
        cookie: member.cookie,
      });
      expect(left.status).toBe(204);
      expect(
        h.db
          .select()
          .from(roomMembers)
          .where(eq(roomMembers.userId, memberRow.id))
          .all()
          .find((row) => row.roomId === room.id)?.lastSeenAt?.getTime(),
      ).toBe(h.clock.now());

      // Leave is bookkeeping only; the disconnect is the client's and the
      // webhook/cache path owns occupancy (design §7.3).
      expect((await rooms(h, admin.cookie))[0]?.activeCount).toBe(2);
      expect(livekit.listed).toHaveLength(listedAfterJoin);
    } finally {
      h.cleanup();
    }
  });

  test("closing a room removes it from the list instead of serving a stale count", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("admin login must succeed");
      }
      const first = await createRoomAs(h, admin.cookie, "First");
      const second = await createRoomAs(h, admin.cookie, "Second");

      livekit.participants = [
        { identity: "a", name: "A", metadata: null },
        { identity: "b", name: "B", metadata: null },
      ];
      expect(await rooms(h, admin.cookie)).toHaveLength(2);

      const closed = await mutate(h, `/rooms/${second.id}`, {
        method: "DELETE",
        cookie: admin.cookie,
      });
      expect(closed.status).toBe(204);

      const remaining = await rooms(h, admin.cookie);
      expect(remaining.map((room) => room.id)).toEqual([first.id]);
      expect(remaining[0]?.activeCount).toBe(2);
    } finally {
      h.cleanup();
    }
  });
});
