import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEntries, sessions } from "../src/db/schema";
import type { Logger } from "../src/logging";
import { createLiveKitRevocationHook } from "../src/rooms";
import {
  LiveKitTimeoutError,
  REMOVE_PARTICIPANT_MAX_ATTEMPTS,
  REMOVE_PARTICIPANT_RETRY_DELAY_MS,
  REMOVE_PARTICIPANT_TIMEOUT_MS,
  withRemoveParticipantDeadline,
  type LiveKitService,
} from "../src/rooms/livekit";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  login,
  mutate,
  type Harness,
} from "./support/auth";
import {
  FakeLiveKit,
  HangingLiveKit,
  auditActions,
  createRoomAs,
  joinAs,
  userByName,
} from "./support/rooms";

/**
 * Per-call deadline used by the deadline tests: small enough for a fast suite,
 * still far above a healthy in-process call.
 */
const TEST_TIMEOUT_MS = 20;

interface LogRecord {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields?: Record<string, unknown>;
}

/** Captures log records so a test can assert on warnings. */
class CapturingLogger implements Logger {
  readonly records: LogRecord[] = [];

  debug(message: string, fields?: Record<string, unknown>): void {
    this.push("debug", message, fields);
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.push("info", message, fields);
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.push("warn", message, fields);
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.push("error", message, fields);
  }

  warnings(message: string): LogRecord[] {
    return this.records.filter(
      (record) => record.level === "warn" && record.message === message,
    );
  }

  private push(
    level: LogRecord["level"],
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    this.records.push({
      level,
      message,
      ...(fields === undefined ? {} : { fields }),
    });
  }
}

/** FakeLiveKit whose RemoveParticipant fails a fixed number of times first. */
class FlakyLiveKit extends FakeLiveKit {
  attempts = 0;
  failuresRemaining: number;

  constructor(failures: number) {
    super();
    this.failuresRemaining = failures;
  }

  override async removeParticipant(
    roomId: string,
    identity: string,
  ): Promise<void> {
    this.attempts += 1;
    this.removed.push({ roomId, identity });
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("livekit is unreachable");
    }
  }
}

interface RevocationSetup {
  readonly h: Harness;
  readonly livekit: FakeLiveKit;
  readonly adminCookie: string;
  readonly memberCookie: string;
  readonly memberId: string;
  readonly roomId: string;
  /** Every open room the member joined, in creation order. */
  readonly roomIds: readonly string[];
}

interface SetupOptions {
  /** Open rooms the member joins; defaults to 1. */
  readonly roomCount?: number;
  /** A bounded wrapper over `livekit`; the app ejects through it when given. */
  readonly bound?: LiveKitService;
}

/** The app builds the real LiveKit revocation hook over the fake service. */
async function setup(
  livekit: FakeLiveKit = new FakeLiveKit(),
  logger?: Logger,
  options: SetupOptions = {},
): Promise<RevocationSetup> {
  const roomCount = Math.max(1, options.roomCount ?? 1);
  const h = createHarness({
    rooms: { livekit: options.bound ?? livekit },
    useRealRevocation: true,
    ...(logger === undefined ? {} : { logger }),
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
  const room = await createRoomAs(h, admin.cookie, "Ride");
  const joined = await joinAs(h, member.cookie, room.id);
  if (joined.status !== 200) {
    throw new Error(`member join failed: ${joined.status}`);
  }
  const roomIds: string[] = [room.id];
  for (let index = 2; index <= roomCount; index += 1) {
    const extra = await createRoomAs(h, admin.cookie, `Ride ${index}`);
    roomIds.push(extra.id);
    const extraJoin = await joinAs(h, member.cookie, extra.id);
    if (extraJoin.status !== 200) {
      throw new Error(`member join failed: ${extraJoin.status}`);
    }
  }
  return {
    h,
    livekit,
    adminCookie: admin.cookie,
    memberCookie: member.cookie,
    memberId: memberRow.id,
    roomId: room.id,
    roomIds,
  };
}

describe("LiveKit revocation hook", () => {
  test("removing a user from the allowlist ejects them from their open room", async () => {
    const { h, livekit, adminCookie, memberCookie, memberId, roomId } =
      await setup();
    try {
      expect(
        h.db.select().from(sessions).where(eq(sessions.userId, memberId)).all(),
      ).toHaveLength(1);

      const response = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: adminCookie },
      );
      expect(response.status).toBe(204);

      // The durable revocation path is the real hook: RemoveParticipant for
      // the user's open room membership (design §3.4, §12.2).
      expect(livekit.removed).toEqual([{ roomId, identity: memberId }]);
      expect(
        h.db.select().from(sessions).where(eq(sessions.userId, memberId)).all(),
      ).toHaveLength(0);
      expect(
        h.db
          .select()
          .from(auditEntries)
          .where(eq(auditEntries.action, "allowlist.remove"))
          .all(),
      ).toHaveLength(1);

      const after = await mutate(h, `/rooms/${roomId}/join`, {
        method: "POST",
        cookie: memberCookie,
      });
      expect(after.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });

  test("admin revoke ejects the user from their current room", async () => {
    const { h, livekit, adminCookie, memberId, roomId } = await setup();
    try {
      const response = await mutate(
        h,
        `/admin/users/${memberId}/revoke`,
        { method: "POST", cookie: adminCookie },
      );
      expect(response.status).toBe(204);

      expect(livekit.removed).toEqual([{ roomId, identity: memberId }]);
      expect(
        h.db.select().from(sessions).where(eq(sessions.userId, memberId)).all(),
      ).toHaveLength(0);
      expect(auditActions(h).filter((action) => action === "user.revoke")).toHaveLength(
        1,
      );
    } finally {
      h.cleanup();
    }
  });

  test("a transient RemoveParticipant failure is retried up to 3 attempts", async () => {
    const { h, memberId, roomId } = await setup();
    try {
      const flaky = new FlakyLiveKit(2);
      const logger = new CapturingLogger();
      const delays: number[] = [];
      const hook = createLiveKitRevocationHook({
        db: h.db,
        livekit: flaky,
        logger,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      await hook.revoke({ userId: memberId, email: "rider@example.com" });

      // Two failures followed by a success: exactly three calls, 1 s apart.
      expect(flaky.attempts).toBe(3);
      expect(flaky.removed).toEqual([
        { roomId, identity: memberId },
        { roomId, identity: memberId },
        { roomId, identity: memberId },
      ]);
      expect(delays).toEqual([1_000, 1_000]);
      expect(logger.warnings("rooms.revocation_attempt_failed")).toHaveLength(2);
      expect(logger.warnings("rooms.revocation_failed")).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("when every attempt fails the hook warns and the request still completes", async () => {
    const livekit = new FlakyLiveKit(Number.POSITIVE_INFINITY);
    const logger = new CapturingLogger();
    const { h, adminCookie, memberId, roomId } = await setup(livekit, logger);
    try {
      const response = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: adminCookie },
      );
      // The durable layers still apply: the admin action is not blocked by an
      // unreachable LiveKit.
      expect(response.status).toBe(204);
      expect(livekit.attempts).toBe(3);
      expect(livekit.removed).toHaveLength(3);

      expect(logger.warnings("rooms.revocation_attempt_failed")).toHaveLength(3);
      const final = logger.warnings("rooms.revocation_failed");
      expect(final).toHaveLength(1);
      expect(final[0]?.fields).toMatchObject({
        roomId,
        userId: memberId,
        attempts: 3,
      });

      expect(
        h.db.select().from(sessions).where(eq(sessions.userId, memberId)).all(),
      ).toHaveLength(0);
      expect(
        h.db
          .select()
          .from(auditEntries)
          .where(eq(auditEntries.action, "allowlist.remove"))
          .all(),
      ).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("a hung LiveKit ejects every open room concurrently inside one bound", async () => {
    const hanging = new HangingLiveKit();
    const { h, adminCookie, memberId, roomIds } = await setup(
      hanging,
      undefined,
      {
        roomCount: 3,
        bound: withRemoveParticipantDeadline(hanging, TEST_TIMEOUT_MS),
      },
    );
    try {
      const started = performance.now();
      const response = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: adminCookie },
      );
      const elapsed = performance.now() - started;

      // The admin action completes even though no ejection can succeed.
      expect(response.status).toBe(204);
      expect(roomIds).toHaveLength(3);

      // Every open room is attempted, each with the same bounded retry.
      expect(hanging.attempts).toBe(
        roomIds.length * REMOVE_PARTICIPANT_MAX_ATTEMPTS,
      );
      expect(hanging.removed.map((entry) => entry.roomId).sort()).toEqual(
        [...roomIds, ...roomIds, ...roomIds].sort(),
      );

      // Serial ejection would cost ~3 x (3 x 20 ms + 2 x 1 s) = 6.2 s; the
      // concurrent hook pays the 1 s spacing once, so one bound covers all.
      expect(elapsed).toBeLessThan(4_000);

      expect(
        h.db.select().from(sessions).where(eq(sessions.userId, memberId)).all(),
      ).toHaveLength(0);
      expect(
        h.db
          .select()
          .from(auditEntries)
          .where(eq(auditEntries.action, "allowlist.remove"))
          .all(),
      ).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("a revocation with no open membership does not call RemoveParticipant", async () => {
    const livekit = new FakeLiveKit();
    const h = createHarness({ rooms: { livekit }, useRealRevocation: true });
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

      const response = await mutate(
        h,
        `/admin/users/${memberRow.id}/revoke`,
        { method: "POST", cookie: admin.cookie },
      );
      expect(response.status).toBe(204);
      expect(livekit.removed).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("RemoveParticipant per-call deadline", () => {
  test("a hung RemoveParticipant rejects at the deadline", async () => {
    const hanging = new HangingLiveKit();
    const bounded = withRemoveParticipantDeadline(hanging, TEST_TIMEOUT_MS);

    const started = performance.now();
    const error = await bounded
      .removeParticipant("room-1", "user-1")
      .catch((caught: unknown) => caught);
    const elapsed = performance.now() - started;

    expect(error).toBeInstanceOf(LiveKitTimeoutError);
    expect((error as LiveKitTimeoutError).timeoutMs).toBe(TEST_TIMEOUT_MS);
    // The message names the operation and the deadline and carries no secret.
    expect((error as Error).message).toBe(
      `RemoveParticipant timed out after ${TEST_TIMEOUT_MS} ms`,
    );
    expect(elapsed).toBeGreaterThanOrEqual(TEST_TIMEOUT_MS / 2);
    expect(elapsed).toBeLessThan(1_000);
    expect(hanging.attempts).toBe(1);
  });

  test("a healthy RemoveParticipant is unaffected by the deadline", async () => {
    const livekit = new FakeLiveKit();
    const bounded = withRemoveParticipantDeadline(livekit, TEST_TIMEOUT_MS);

    await bounded.removeParticipant("room-1", "user-1");

    expect(livekit.removed).toEqual([{ roomId: "room-1", identity: "user-1" }]);
  });

  test("the deadline timer never outlives the call", async () => {
    const created: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((
      handler: () => void,
      timeout?: number,
    ) => {
      const handle = realSetTimeout(handler, timeout);
      created.push(handle);
      return handle;
    }) as unknown as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((handle?: unknown) => {
      cleared.push(handle);
      realClearTimeout(handle as ReturnType<typeof setTimeout>);
    }) as unknown as typeof globalThis.clearTimeout;

    try {
      const bounded = withRemoveParticipantDeadline(
        new HangingLiveKit(),
        10,
      );
      await bounded
        .removeParticipant("room-1", "user-1")
        .catch(() => undefined);
      const healthy = withRemoveParticipantDeadline(
        new FakeLiveKit(),
        10,
      );
      await healthy.removeParticipant("room-1", "user-1");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }

    expect(created.length).toBe(2);
    // Every armed deadline is cleared, so no timer keeps the process alive.
    expect(cleared).toEqual(created);
  });

  test("a timed-out attempt is a failed attempt and the retry still gives up", async () => {
    const { h, memberId, roomId } = await setup();
    try {
      const hanging = new HangingLiveKit();
      const logger = new CapturingLogger();
      const delays: number[] = [];
      const hook = createLiveKitRevocationHook({
        db: h.db,
        livekit: withRemoveParticipantDeadline(hanging, TEST_TIMEOUT_MS),
        logger,
        // Real 1 s spacing would add 2 s per test; assert the delay instead.
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      const started = performance.now();
      await hook.revoke({ userId: memberId, email: "rider@example.com" });
      const elapsed = performance.now() - started;

      // Three timed-out attempts, two waits: no unbounded hang.
      expect(hanging.attempts).toBe(REMOVE_PARTICIPANT_MAX_ATTEMPTS);
      expect(hanging.removed).toHaveLength(REMOVE_PARTICIPANT_MAX_ATTEMPTS);
      expect(delays).toEqual([1_000, 1_000]);
      expect(elapsed).toBeLessThan(
        REMOVE_PARTICIPANT_MAX_ATTEMPTS * TEST_TIMEOUT_MS + 1_000,
      );

      const failures = logger.warnings("rooms.revocation_attempt_failed");
      expect(failures).toHaveLength(REMOVE_PARTICIPANT_MAX_ATTEMPTS);
      for (const failure of failures) {
        expect(failure.fields).toMatchObject({
          roomId,
          userId: memberId,
          attempts: REMOVE_PARTICIPANT_MAX_ATTEMPTS,
          timedOut: true,
          error: `RemoveParticipant timed out after ${TEST_TIMEOUT_MS} ms`,
        });
      }

      const final = logger.warnings("rooms.revocation_failed");
      expect(final).toHaveLength(1);
      expect(final[0]?.fields).toMatchObject({
        roomId,
        userId: memberId,
        attempts: 3,
        timedOut: true,
      });
    } finally {
      h.cleanup();
    }
  });

  test("the default deadline keeps the worst case under the 30 s proxy timeout", () => {
    const worstCaseMs =
      REMOVE_PARTICIPANT_MAX_ATTEMPTS * REMOVE_PARTICIPANT_TIMEOUT_MS +
      (REMOVE_PARTICIPANT_MAX_ATTEMPTS - 1) *
        REMOVE_PARTICIPANT_RETRY_DELAY_MS;

    // 3 x 3 s attempts + 2 x 1 s spacing (nginx proxy_read_timeout is 30 s).
    expect(worstCaseMs).toBe(11_000);
    expect(worstCaseMs).toBeLessThan(30_000);
  });
});
