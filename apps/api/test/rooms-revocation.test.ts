import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEntries, sessions } from "../src/db/schema";
import type { Logger } from "../src/logging";
import { createLiveKitRevocationHook } from "../src/rooms";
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
  auditActions,
  createRoomAs,
  joinAs,
  userByName,
} from "./support/rooms";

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
}

/** The app builds the real LiveKit revocation hook over the fake service. */
async function setup(
  livekit: FakeLiveKit = new FakeLiveKit(),
  logger?: Logger,
): Promise<RevocationSetup> {
  const h = createHarness({
    rooms: { livekit },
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
  return {
    h,
    livekit,
    adminCookie: admin.cookie,
    memberCookie: member.cookie,
    memberId: memberRow.id,
    roomId: room.id,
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
