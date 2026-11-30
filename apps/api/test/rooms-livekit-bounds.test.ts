import { describe, expect, test } from "bun:test";
import {
  ERROR_MESSAGES,
  REQUEST_ID_HEADER,
  type ApiErrorBody,
  type RoomSummary,
} from "@mono-talk/shared";
import type { Logger } from "../src/logging";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  getWithSession,
  login,
  mutate,
  type Harness,
} from "./support/auth";
import { FakeLiveKit, createRoomAs, joinAs } from "./support/rooms";

/**
 * Per-call deadline used by the bounds tests: small enough for a fast suite,
 * still far above a healthy in-process call.
 */
const TEST_DEADLINE_MS = 25;

/**
 * Documented upper bound on concurrent occupancy reads for `GET /rooms`
 * (rooms/index.ts, OCCUPANCY_FETCH_CONCURRENCY).
 */
const OCCUPANCY_BOUND = 4;

interface LogRecord {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields?: Record<string, unknown>;
}

/** Captures log records so a test can assert on warnings. */
class CapturingLogger implements Logger {
  readonly records: LogRecord[] = [];

  debug(message: string, fields?: Record<string, unknown>): void {
    this.records.push({ level: "debug", message, fields });
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.records.push({ level: "info", message, fields });
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.records.push({ level: "warn", message, fields });
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.records.push({ level: "error", message, fields });
  }

  warnings(message: string): LogRecord[] {
    return this.records.filter(
      (record) => record.level === "warn" && record.message === message,
    );
  }
}

function neverSettles(): Promise<never> {
  return new Promise<never>(() => {});
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** LiveKit fake whose calls can stall and/or settle after the deadline. */
class BoundedLiveKit extends FakeLiveKit {
  /** Rooms whose `listParticipants` never settles (a stalled LiveKit call). */
  readonly stalledRooms = new Set<string>();
  /** When true, `createRoom` never settles. */
  createRoomStalls = false;
  /** When true, `deleteRoom` never settles. */
  deleteRoomStalls = false;
  /** When set, `createRoom` rejects this long after it starts (late settle). */
  lateRejectAfterMs: number | null = null;
  /** Artificial work per `listParticipants` call (concurrency observation). */
  listDelayMs = 0;
  /** Calls in flight and the highest value seen, for the fan-out bound. */
  inFlight = 0;
  maxInFlight = 0;

  override async createRoom(roomId: string): Promise<void> {
    this.created.push(roomId);
    if (this.createRoomStalls) {
      return neverSettles();
    }
    if (this.lateRejectAfterMs !== null) {
      await sleep(this.lateRejectAfterMs);
      throw new Error("late LiveKit failure");
    }
  }

  override async deleteRoom(roomId: string): Promise<void> {
    this.deleted.push(roomId);
    if (this.deleteRoomStalls) {
      return neverSettles();
    }
  }

  override async listParticipants(roomId: string) {
    this.listed.push(roomId);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.listDelayMs > 0) {
        await sleep(this.listDelayMs);
      }
      if (this.stalledRooms.has(roomId)) {
        return neverSettles();
      }
      return this.participants.map((participant) => ({ ...participant }));
    } finally {
      this.inFlight -= 1;
    }
  }
}

async function rooms(
  h: Harness,
  cookie: string,
): Promise<Map<string, number | null>> {
  const response = await getWithSession(h, "/rooms", cookie);
  expect(response.status).toBe(200);
  const body = (await response.json()) as RoomSummary[];
  return new Map(body.map((room) => [room.id, room.activeCount]));
}

async function setup(
  livekit: BoundedLiveKit,
  options: { logger?: Logger } = {},
): Promise<{ h: Harness; cookie: string }> {
  const h = createHarness({
    rooms: {
      livekit,
      livekitDeadlines: {
        requestTimeoutMs: TEST_DEADLINE_MS,
        tokenTimeoutMs: TEST_DEADLINE_MS,
        removeParticipantTimeoutMs: TEST_DEADLINE_MS,
      },
    },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  if (admin.cookie === null) {
    throw new Error("admin login must succeed");
  }
  return { h, cookie: admin.cookie };
}

describe("GET /rooms with a stalled LiveKit", () => {
  test("a stalled room yields a null count while the other rooms still resolve", async () => {
    const livekit = new BoundedLiveKit();
    const { h, cookie } = await setup(livekit);
    try {
      livekit.participants = [
        { identity: "a", name: "A", metadata: null },
        { identity: "b", name: "B", metadata: null },
      ];
      const first = await createRoomAs(h, cookie, "First");
      const stalled = await createRoomAs(h, cookie, "Stalled");
      const third = await createRoomAs(h, cookie, "Third");
      livekit.stalledRooms.add(stalled.id);

      const started = performance.now();
      const counts = await rooms(h, cookie);
      const elapsed = performance.now() - started;

      // The list answers instead of hanging on the stalled call, and only that
      // room degrades to "unknown": the others keep their real count.
      expect(counts.get(stalled.id)).toBeNull();
      expect(counts.get(first.id)).toBe(2);
      expect(counts.get(third.id)).toBe(2);
      expect(elapsed).toBeLessThan(1_000);
      // Every room was attempted exactly once; the deadline ended the stall.
      expect(livekit.listed).toHaveLength(3);
    } finally {
      h.cleanup();
    }
  });

  test("a stalled room is retried on the next read instead of being cached", async () => {
    const livekit = new BoundedLiveKit();
    const { h, cookie } = await setup(livekit);
    try {
      livekit.participants = [{ identity: "a", name: "A", metadata: null }];
      const room = await createRoomAs(h, cookie, "Ride");
      livekit.stalledRooms.add(room.id);

      expect((await rooms(h, cookie)).get(room.id)).toBeNull();
      const listedAfterStall = livekit.listed.length;

      livekit.stalledRooms.delete(room.id);
      expect((await rooms(h, cookie)).get(room.id)).toBe(1);
      expect(livekit.listed.length).toBe(listedAfterStall + 1);
    } finally {
      h.cleanup();
    }
  });

  test("occupancy reads never exceed the documented fan-out bound", async () => {
    const livekit = new BoundedLiveKit();
    livekit.listDelayMs = 5;
    const { h, cookie } = await setup(livekit);
    try {
      livekit.participants = [{ identity: "a", name: "A", metadata: null }];
      const roomIds: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        roomIds.push((await createRoomAs(h, cookie, `Ride ${index}`)).id);
      }

      const counts = await rooms(h, cookie);

      expect(counts.size).toBe(roomIds.length);
      for (const roomId of roomIds) {
        expect(counts.get(roomId)).toBe(1);
      }
      expect(livekit.listed).toHaveLength(roomIds.length);
      // Bounded, not serial: more than one read runs at a time, never above 4.
      expect(livekit.maxInFlight).toBeGreaterThan(1);
      expect(livekit.maxInFlight).toBeLessThanOrEqual(OCCUPANCY_BOUND);
    } finally {
      h.cleanup();
    }
  });
});

describe("LiveKit management calls that exceed their deadline", () => {
  test("a stalled CreateRoom answers the existing 503 envelope", async () => {
    const livekit = new BoundedLiveKit();
    livekit.createRoomStalls = true;
    const logger = new CapturingLogger();
    const { h, cookie } = await setup(livekit, { logger });
    try {
      const owner = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (owner.cookie === null) {
        throw new Error("owner login must succeed");
      }
      const room = await createRoomAs(h, cookie);

      const started = performance.now();
      const response = await joinAs(h, owner.cookie, room.id);
      const elapsed = performance.now() - started;

      expect(response.status).toBe(503);
      const body = (await response.json()) as ApiErrorBody;
      expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(body.error.message).toBe(ERROR_MESSAGES.UPSTREAM_UNAVAILABLE);
      expect(body.error.requestId.length).toBeGreaterThan(0);
      expect(response.headers.get(REQUEST_ID_HEADER)).toBe(
        body.error.requestId,
      );
      expect(elapsed).toBeLessThan(1_000);

      const failures = logger.warnings("rooms.create_room_failed");
      expect(failures).toHaveLength(1);
      expect(failures[0]?.fields).toMatchObject({
        roomId: room.id,
        error: `CreateRoom timed out after ${TEST_DEADLINE_MS} ms`,
      });
    } finally {
      h.cleanup();
    }
  });

  test("a stalled DeleteRoom answers the existing 503 envelope and leaves the room open", async () => {
    const livekit = new BoundedLiveKit();
    livekit.deleteRoomStalls = true;
    const logger = new CapturingLogger();
    const { h, cookie } = await setup(livekit, { logger });
    try {
      const room = await createRoomAs(h, cookie, "Ride");
      const listedBefore = livekit.listed.length;

      const started = performance.now();
      const response = await mutate(h, `/rooms/${room.id}`, {
        method: "DELETE",
        cookie,
      });
      const elapsed = performance.now() - started;

      expect(response.status).toBe(503);
      const body = (await response.json()) as ApiErrorBody;
      expect(body.error.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(elapsed).toBeLessThan(1_000);

      // The delete rolled back: no close, no roster wipe, and the next list
      // still contains the room.
      const remaining = await rooms(h, cookie);
      expect(remaining.has(room.id)).toBe(true);
      expect(livekit.deleted).toEqual([room.id]);
      expect(livekit.listed.length).toBe(listedBefore + 1);
    } finally {
      h.cleanup();
    }
  });

  test("a LiveKit call that rejects after its deadline leaves no unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };

    const livekit = new BoundedLiveKit();
    livekit.lateRejectAfterMs = TEST_DEADLINE_MS * 4;
    const logger = new CapturingLogger();
    const { h, cookie } = await setup(livekit, { logger });
    try {
      const owner = await login(h, "rider@example.com", { sub: "sub-rider" });
      const ownerCookie = owner.cookie;
      if (ownerCookie === null) {
        throw new Error("owner login must succeed");
      }
      const room = await createRoomAs(h, cookie);

      // Let the harness's own settled work flush before the window opens.
      await sleep(20);
      process.on("unhandledRejection", onRejection);
      try {
        const response = await joinAs(h, ownerCookie, room.id);
        expect(response.status).toBe(503);
        // Wait past the late rejection: the settled race must swallow it.
        await sleep(livekit.lateRejectAfterMs + 40);
      } finally {
        process.off("unhandledRejection", onRejection);
      }

      expect(rejections).toEqual([]);
      // The deadline, not the late error, produced the envelope.
      const failures = logger.warnings("rooms.create_room_failed");
      expect(failures).toHaveLength(1);
      expect(failures[0]?.fields).toMatchObject({
        roomId: room.id,
        error: `CreateRoom timed out after ${TEST_DEADLINE_MS} ms`,
      });
    } finally {
      h.cleanup();
    }
  });
});
