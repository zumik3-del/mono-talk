import { afterEach, describe, expect, test } from "bun:test";
import {
  OCCUPANCY_CACHE_TTL_MS,
  ROOM_IDLE_CLOSE_AFTER_MS,
} from "@mono-talk/shared";
import { eq } from "drizzle-orm";
import { closeIdleRooms } from "../src/rooms/closer";
import { LiveKitTimeoutError } from "../src/rooms/livekit";
import { OccupancyCache } from "../src/rooms/occupancy";
import { auditEntries, rooms } from "../src/db/schema";
import { createMigratedDatabase, type TempDatabase } from "./support/database";
import {
  FakeLiveKit,
  liveKitNotFoundError,
  liveKitTwirpError,
} from "./support/rooms";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Database = TempDatabase["handle"]["db"];

let temp: TempDatabase | null = null;

function database(): TempDatabase {
  temp = createMigratedDatabase();
  return temp;
}

afterEach(() => {
  temp?.cleanup();
  temp = null;
});

function seedRoom(
  db: Database,
  input: {
    readonly id: string;
    readonly kind?: "main" | "event";
    readonly createdAt: number;
    readonly emptyAt?: number | null;
    readonly closedAt?: number | null;
  },
): void {
  db.insert(rooms)
    .values({
      id: input.id,
      name: input.id,
      kind: input.kind ?? "event",
      ownerUserId: null,
      createdAt: new Date(input.createdAt),
      updatedAt: new Date(input.createdAt),
      emptyAt:
        input.emptyAt === undefined || input.emptyAt === null
          ? null
          : new Date(input.emptyAt),
      closedAt:
        input.closedAt === undefined || input.closedAt === null
          ? null
          : new Date(input.closedAt),
    })
    .run();
}

function rowOf(db: Database, roomId: string) {
  return db.select().from(rooms).where(eq(rooms.id, roomId)).get();
}

function closeAuditRows(db: Database) {
  return db
    .select()
    .from(auditEntries)
    .where(eq(auditEntries.action, "room.close"))
    .all();
}

class ShiftingLiveKit extends FakeLiveKit {
  shift: (() => void) | null = null;

  override async listParticipants(
    roomId: string,
  ): ReturnType<FakeLiveKit["listParticipants"]> {
    const participants = await super.listParticipants(roomId);
    this.shift?.();
    return participants;
  }
}

describe("idle room candidates", () => {
  test("selects open event rooms by coalesce(empty_at, created_at), excluding main and closed rooms", async () => {
    const db = database().handle.db;
    seedRoom(db, { id: "room-unstamped", createdAt: NOW - 2 * HOUR_MS });
    seedRoom(db, {
      id: "room-empty-old",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    seedRoom(db, {
      id: "room-empty-recent",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 10 * MINUTE_MS,
    });
    seedRoom(db, { id: "room-fresh", createdAt: NOW - 10 * MINUTE_MS });
    seedRoom(db, {
      id: "room-main",
      kind: "main",
      createdAt: NOW - 5 * HOUR_MS,
    });
    seedRoom(db, {
      id: "room-closed",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 3 * HOUR_MS,
      closedAt: NOW - HOUR_MS,
    });

    const livekit = new FakeLiveKit();
    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(2);
    expect([...livekit.listed].sort()).toEqual([
      "room-empty-old",
      "room-unstamped",
    ]);
    expect(report.emptied).toBe(1);
    expect(report.closed).toBe(1);
    expect(report.repaired).toBe(0);
    expect(rowOf(db, "room-unstamped")?.emptyAt?.getTime()).toBe(NOW);
    expect(rowOf(db, "room-unstamped")?.closedAt).toBeNull();
    expect(rowOf(db, "room-empty-old")?.emptyAt?.getTime()).toBe(
      NOW - 2 * HOUR_MS,
    );
    expect(rowOf(db, "room-empty-old")?.closedAt?.getTime()).toBe(NOW);
    expect(rowOf(db, "room-empty-recent")?.emptyAt?.getTime()).toBe(
      NOW - 10 * MINUTE_MS,
    );
    expect(rowOf(db, "room-main")?.emptyAt).toBeNull();
    expect(rowOf(db, "room-main")?.closedAt).toBeNull();
  });

  test("an occupied room is never closed and a stale empty_at is cleared", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-occupied",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    const livekit = new FakeLiveKit();
    livekit.participantsByRoom.set("room-occupied", [
      { identity: "rider-1", name: "Rider", metadata: null },
    ]);

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(1);
    expect(report.repaired).toBe(1);
    expect(report.closed).toBe(0);
    expect(rowOf(db, "room-occupied")?.emptyAt).toBeNull();
    expect(rowOf(db, "room-occupied")?.closedAt).toBeNull();
    expect(closeAuditRows(db)).toHaveLength(0);
  });

  test("the cutoff boundary is strict: exactly one hour stays open, one millisecond older closes", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-at-boundary",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - ROOM_IDLE_CLOSE_AFTER_MS,
    });
    seedRoom(db, {
      id: "room-due",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - ROOM_IDLE_CLOSE_AFTER_MS - 1,
    });
    const livekit = new FakeLiveKit();

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(1);
    expect(livekit.listed).toEqual(["room-due"]);
    expect(report.closed).toBe(1);
    expect(rowOf(db, "room-at-boundary")?.closedAt).toBeNull();
    expect(rowOf(db, "room-at-boundary")?.emptyAt?.getTime()).toBe(
      NOW - ROOM_IDLE_CLOSE_AFTER_MS,
    );
    expect(rowOf(db, "room-due")?.closedAt?.getTime()).toBe(NOW);
  });
});

describe("idle room close", () => {
  test("closes an empty room once with exactly one audit row, drops its occupancy and never calls DeleteRoom", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-idle",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 61 * MINUTE_MS,
    });
    seedRoom(db, {
      id: "room-other",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 30 * MINUTE_MS,
    });
    const livekit = new FakeLiveKit();
    const occupancy = new OccupancyCache();
    occupancy.set("room-idle", 4, NOW);
    occupancy.set("room-other", 2, NOW);

    const report = await closeIdleRooms({
      db,
      livekit,
      occupancy,
      now: NOW,
    });

    expect(report.candidates).toBe(1);
    expect(report.closed).toBe(1);
    expect(rowOf(db, "room-idle")?.closedAt?.getTime()).toBe(NOW);
    expect(rowOf(db, "room-idle")?.emptyAt?.getTime()).toBe(
      NOW - 61 * MINUTE_MS,
    );
    expect(livekit.deleted).toEqual([]);
    expect(
      occupancy.peek("room-idle", NOW, OCCUPANCY_CACHE_TTL_MS),
    ).toBeNull();
    expect(occupancy.peek("room-other", NOW, OCCUPANCY_CACHE_TTL_MS)).toBe(2);

    const audit = closeAuditRows(db);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorUserId).toBeNull();
    expect(audit[0]?.targetType).toBe("room");
    expect(audit[0]?.targetId).toBe("room-idle");
    expect(audit[0]?.meta).toEqual({
      reason: "idle",
      emptyAt: NOW - 61 * MINUTE_MS,
      observedParticipants: 0,
    });

    const second = await closeIdleRooms({ db, livekit, occupancy, now: NOW });
    expect(second.candidates).toBe(0);
    expect(second.closed).toBe(0);
    expect(closeAuditRows(db)).toHaveLength(1);
  });

  test("a room whose empty_at moves during the run is not closed by the stale observation", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-idle",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    const livekit = new ShiftingLiveKit();
    livekit.shift = () => {
      db.update(rooms)
        .set({ emptyAt: new Date(NOW - MINUTE_MS) })
        .where(eq(rooms.id, "room-idle"))
        .run();
    };

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(1);
    expect(report.closed).toBe(0);
    expect(rowOf(db, "room-idle")?.closedAt).toBeNull();
    expect(rowOf(db, "room-idle")?.emptyAt?.getTime()).toBe(
      NOW - MINUTE_MS,
    );
    expect(closeAuditRows(db)).toHaveLength(0);
  });
});

describe("idle room close on a missing media room", () => {
  test("a NOT_FOUND rejection is zero participants and closes an idle room once", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-reaped",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 61 * MINUTE_MS,
    });
    const livekit = new FakeLiveKit();
    livekit.failures.set("room-reaped", liveKitNotFoundError("room-reaped"));

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(livekit.listed).toEqual(["room-reaped"]);
    expect(report.candidates).toBe(1);
    expect(report.unverifiable).toBe(0);
    expect(report.closed).toBe(1);
    expect(report.emptied).toBe(0);
    expect(report.repaired).toBe(0);
    expect(livekit.deleted).toEqual([]);
    expect(rowOf(db, "room-reaped")?.closedAt?.getTime()).toBe(NOW);
    expect(rowOf(db, "room-reaped")?.emptyAt?.getTime()).toBe(
      NOW - 61 * MINUTE_MS,
    );

    const audit = closeAuditRows(db);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorUserId).toBeNull();
    expect(audit[0]?.targetType).toBe("room");
    expect(audit[0]?.targetId).toBe("room-reaped");
    expect(audit[0]?.meta).toEqual({
      reason: "idle",
      emptyAt: NOW - 61 * MINUTE_MS,
      observedParticipants: 0,
    });
  });

  test("a never-joined room past the cutoff is collected through NOT_FOUND, stamped and closed on a later run", async () => {
    const db = database().handle.db;
    seedRoom(db, { id: "room-never-joined", createdAt: NOW - 2 * HOUR_MS });
    const livekit = new FakeLiveKit();
    livekit.failures.set(
      "room-never-joined",
      liveKitNotFoundError("room-never-joined"),
    );

    const first = await closeIdleRooms({ db, livekit, now: NOW });

    expect(first.candidates).toBe(1);
    expect(first.unverifiable).toBe(0);
    expect(first.emptied).toBe(1);
    expect(first.closed).toBe(0);
    expect(rowOf(db, "room-never-joined")?.emptyAt?.getTime()).toBe(NOW);
    expect(rowOf(db, "room-never-joined")?.closedAt).toBeNull();
    expect(closeAuditRows(db)).toHaveLength(0);

    const later = NOW + ROOM_IDLE_CLOSE_AFTER_MS + 1;
    const second = await closeIdleRooms({ db, livekit, now: later });

    expect(second.candidates).toBe(1);
    expect(second.closed).toBe(1);
    expect(rowOf(db, "room-never-joined")?.closedAt?.getTime()).toBe(later);
    const audit = closeAuditRows(db);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.targetId).toBe("room-never-joined");
    expect(audit[0]?.meta).toEqual({
      reason: "idle",
      emptyAt: NOW,
      observedParticipants: 0,
    });
  });
});

describe("idle room verification failures", () => {
  test("a throwing listParticipants leaves the room untouched", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-idle",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    const livekit = new FakeLiveKit();
    livekit.failures.set("room-idle", new Error("listParticipants failed"));

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(1);
    expect(report.unverifiable).toBe(1);
    expect(report.closed).toBe(0);
    expect(report.emptied).toBe(0);
    expect(report.repaired).toBe(0);
    expect(rowOf(db, "room-idle")?.emptyAt?.getTime()).toBe(
      NOW - 2 * HOUR_MS,
    );
    expect(rowOf(db, "room-idle")?.closedAt).toBeNull();
    expect(closeAuditRows(db)).toHaveLength(0);
  });

  test("a timeout-shaped rejection stays unverifiable with zero writes", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-timeout",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    const livekit = new FakeLiveKit();
    livekit.failures.set(
      "room-timeout",
      new LiveKitTimeoutError("ListParticipants", 3_000),
    );
    const before = db.select().from(rooms).all();

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect(report.candidates).toBe(1);
    expect(report.unverifiable).toBe(1);
    expect(report.closed).toBe(0);
    expect(report.emptied).toBe(0);
    expect(report.repaired).toBe(0);
    expect(db.select().from(rooms).all()).toEqual(before);
    expect(closeAuditRows(db)).toHaveLength(0);
  });

  test("an unavailable rejection stays unverifiable: no stamp, no close, no audit", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-outage-empty",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    seedRoom(db, {
      id: "room-outage-unstamped",
      createdAt: NOW - 2 * HOUR_MS,
    });
    const outage = liveKitTwirpError({
      code: "unavailable",
      status: 503,
      message: "no available server",
    });
    const livekit = new FakeLiveKit();
    livekit.failures.set("room-outage-empty", outage);
    livekit.failures.set("room-outage-unstamped", outage);
    const before = db.select().from(rooms).all();

    const report = await closeIdleRooms({ db, livekit, now: NOW });

    expect([...livekit.listed].sort()).toEqual([
      "room-outage-empty",
      "room-outage-unstamped",
    ]);
    expect(report.candidates).toBe(2);
    expect(report.unverifiable).toBe(2);
    expect(report.emptied).toBe(0);
    expect(report.closed).toBe(0);
    expect(report.repaired).toBe(0);
    expect(db.select().from(rooms).all()).toEqual(before);
    expect(closeAuditRows(db)).toHaveLength(0);
  });

  test("without a LiveKit client the sweep skips every room and writes nothing", async () => {
    const db = database().handle.db;
    seedRoom(db, {
      id: "room-idle",
      createdAt: NOW - 5 * HOUR_MS,
      emptyAt: NOW - 2 * HOUR_MS,
    });
    seedRoom(db, {
      id: "room-unstamped",
      createdAt: NOW - 5 * HOUR_MS,
    });
    const before = db.select().from(rooms).all();

    const report = await closeIdleRooms({ db, livekit: null, now: NOW });

    expect(report.skipped).toBe("no_livekit");
    expect(report.candidates).toBe(2);
    expect(report.closed).toBe(0);
    expect(report.emptied).toBe(0);
    expect(report.repaired).toBe(0);
    expect(report.unverifiable).toBe(0);
    expect(db.select().from(rooms).all()).toEqual(before);
  });
});
