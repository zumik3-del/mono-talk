import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  ROOM_NAME_MAX_LENGTH,
  type RoomSummary,
} from "@mono-talk/shared";
import { MAIN_ROOM_DEFAULT_NAME, ensureMainRoom } from "../src/db/main-room";
import { rooms } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  T0,
  allow,
  createHarness,
  errorCode,
  getWithSession,
  login,
  mutate,
} from "./support/auth";
import {
  FakeLiveKit,
  auditActions,
  createRoomAs,
  joinAs,
} from "./support/rooms";

class ClosingLiveKit extends FakeLiveKit {
  closeAfterCreate: (() => void) | null = null;

  override async createRoom(roomId: string): Promise<void> {
    await super.createRoom(roomId);
    this.closeAfterCreate?.();
  }
}

describe("main room seeding", () => {
  test("two ensureMainRoom calls yield exactly one main row with no owner", () => {
    const h = createHarness();
    try {
      const first = ensureMainRoom(h.db, new Date(T0));
      const second = ensureMainRoom(h.db, new Date(T0 + 1_000));

      expect(first.seeded).toBe(true);
      expect(second.seeded).toBe(false);
      expect(second.roomId).toBe(first.roomId);

      const rows = h.db.select().from(rooms).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(first.roomId);
      expect(rows[0]?.kind).toBe("main");
      expect(rows[0]?.name).toBe(MAIN_ROOM_DEFAULT_NAME);
      expect(rows[0]?.ownerUserId).toBeNull();
      expect(rows[0]?.closedAt).toBeNull();
      expect(rows[0]?.emptyAt).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("POST /rooms hard-codes an event room and refuses a client-supplied kind", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "owner@example.com");
      const owner = await login(h, "owner@example.com", { sub: "sub-owner" });
      if (owner.cookie === null) {
        throw new Error("login must succeed");
      }
      const main = ensureMainRoom(h.db, new Date(T0));

      const attempt = await mutate(h, "/rooms", {
        method: "POST",
        cookie: owner.cookie,
        body: { name: "Sneaky main", kind: "main" },
      });
      expect(attempt.status).toBe(201);
      expect(((await attempt.json()) as RoomSummary).kind).toBe("event");

      const created = await createRoomAs(h, owner.cookie, "Sunday ride");
      expect(created.kind).toBe("event");
      expect(created.ownerUserId).not.toBeNull();
      expect(
        h.db.select().from(rooms).where(eq(rooms.kind, "main")).all(),
      ).toHaveLength(1);
      expect(main.seeded).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});

describe("room list ordering", () => {
  test("GET /rooms lists the main room first and the rest by created_at DESC", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "admin@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("login must succeed");
      }
      const main = ensureMainRoom(h.db, new Date(T0));

      const alpha = await createRoomAs(h, admin.cookie, "Alpha");
      const bravo = await createRoomAs(h, admin.cookie, "Bravo");
      const charlie = await createRoomAs(h, admin.cookie, "Charlie");

      h.db
        .update(rooms)
        .set({ createdAt: new Date(T0 + 9_000) })
        .where(eq(rooms.id, alpha.id))
        .run();
      h.db
        .update(rooms)
        .set({ createdAt: new Date(T0 + 3_000) })
        .where(eq(rooms.id, bravo.id))
        .run();
      h.db
        .update(rooms)
        .set({ createdAt: new Date(T0 + 500) })
        .where(eq(rooms.id, charlie.id))
        .run();

      const response = await getWithSession(h, "/rooms", admin.cookie);
      expect(response.status).toBe(200);
      const body = (await response.json()) as RoomSummary[];
      expect(body.map((room) => room.id)).toEqual([
        main.roomId,
        alpha.id,
        bravo.id,
        charlie.id,
      ]);
      expect(body.map((room) => room.kind)).toEqual([
        "main",
        "event",
        "event",
        "event",
      ]);
      expect(body[0]?.ownerUserId).toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

describe("main room guards", () => {
  test("an admin cannot delete the main room", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, ADMIN_EMAIL);
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      if (admin.cookie === null) {
        throw new Error("login must succeed");
      }
      const main = ensureMainRoom(h.db, new Date(T0));

      const response = await mutate(h, `/rooms/${main.roomId}`, {
        method: "DELETE",
        cookie: admin.cookie,
      });
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe("CONFLICT");
      expect(livekit.deleted).toHaveLength(0);

      const row = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, main.roomId))
        .get();
      expect(row?.closedAt).toBeNull();
      expect(auditActions(h)).not.toContain("room.delete");
    } finally {
      h.cleanup();
    }
  });

  test("PATCH follows owner-or-admin for event rooms and admin-only for main", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "owner@example.com");
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const owner = await login(h, "owner@example.com", { sub: "sub-owner" });
      const rider = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (
        admin.cookie === null ||
        owner.cookie === null ||
        rider.cookie === null
      ) {
        throw new Error("logins must succeed");
      }
      const main = ensureMainRoom(h.db, new Date(T0));
      const event = await createRoomAs(h, owner.cookie, "Ride");

      const byOwner = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body: { name: "Ride two" },
      });
      expect(byOwner.status).toBe(200);
      expect(((await byOwner.json()) as RoomSummary).name).toBe("Ride two");

      const byMember = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: rider.cookie,
        body: { name: "Hijacked" },
      });
      expect(byMember.status).toBe(403);
      expect(await errorCode(byMember)).toBe("FORBIDDEN");

      const byAdmin = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { name: "Ride three" },
      });
      expect(byAdmin.status).toBe(200);
      expect(((await byAdmin.json()) as RoomSummary).name).toBe("Ride three");

      const mainByOwner = await mutate(h, `/rooms/${main.roomId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body: { name: "Not mine" },
      });
      expect(mainByOwner.status).toBe(403);
      expect(await errorCode(mainByOwner)).toBe("FORBIDDEN");

      const mainByAdmin = await mutate(h, `/rooms/${main.roomId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { name: "Night ride" },
      });
      expect(mainByAdmin.status).toBe(200);
      expect(((await mainByAdmin.json()) as RoomSummary).name).toBe(
        "Night ride",
      );
      expect(
        h.db.select().from(rooms).where(eq(rooms.id, main.roomId)).get()?.name,
      ).toBe("Night ride");
    } finally {
      h.cleanup();
    }
  });

  test("PATCH enforces the room-name bounds", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "owner@example.com");
      const owner = await login(h, "owner@example.com", { sub: "sub-owner" });
      if (owner.cookie === null) {
        throw new Error("login must succeed");
      }
      const event = await createRoomAs(h, owner.cookie, "Ride");

      const tooLong = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body: { name: "x".repeat(ROOM_NAME_MAX_LENGTH + 1) },
      });
      expect(tooLong.status).toBe(400);
      expect(await errorCode(tooLong)).toBe("VALIDATION_FAILED");

      const empty = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body: { name: "" },
      });
      expect(empty.status).toBe(400);
      expect(await errorCode(empty)).toBe("VALIDATION_FAILED");

      const whitespace = await mutate(h, `/rooms/${event.id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body: { name: "   " },
      });
      expect(whitespace.status).toBe(400);
      expect(await errorCode(whitespace)).toBe("VALIDATION_FAILED");

      expect(
        h.db.select().from(rooms).where(eq(rooms.id, event.id)).get()?.name,
      ).toBe("Ride");
    } finally {
      h.cleanup();
    }
  });
});

describe("closed-room join", () => {
  test("a room closed during createRoom is deleted again and answers ROOM_CLOSED", async () => {
    const livekit = new ClosingLiveKit();
    const h = createHarness({ rooms: { livekit } });
    try {
      allow(h, "owner@example.com");
      allow(h, "rider@example.com");
      const owner = await login(h, "owner@example.com", { sub: "sub-owner" });
      const rider = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (owner.cookie === null || rider.cookie === null) {
        throw new Error("logins must succeed");
      }
      const event = await createRoomAs(h, owner.cookie, "Ride");

      livekit.closeAfterCreate = () => {
        h.db
          .update(rooms)
          .set({ closedAt: new Date(T0 + 60_000), updatedAt: new Date(T0 + 60_000) })
          .where(eq(rooms.id, event.id))
          .run();
      };

      const response = await joinAs(h, rider.cookie, event.id);
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe("ROOM_CLOSED");
      expect(livekit.created).toEqual([event.id]);
      expect(livekit.deleted).toEqual([event.id]);
      expect(livekit.mintInputs).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
