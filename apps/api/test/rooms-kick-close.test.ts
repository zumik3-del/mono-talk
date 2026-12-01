import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { closeIdleRooms } from "../src/rooms/closer";
import { auditEntries, rooms } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  errorCode,
  login,
  mutate,
  type Harness,
} from "./support/auth";
import {
  FakeLiveKit,
  auditActions,
  createRoomAs,
  joinAs,
  memberRow,
  userByName,
} from "./support/rooms";

const HOUR_MS = 60 * 60_000;

interface KickSetup {
  readonly h: Harness;
  readonly livekit: FakeLiveKit;
  readonly adminCookie: string;
  readonly ownerCookie: string;
  readonly victimCookie: string;
  readonly adminId: string;
  readonly ownerId: string;
  readonly victimId: string;
  readonly roomId: string;
}

class SweepingDeleteLiveKit extends FakeLiveKit {
  sweep: (() => Promise<void>) | null = null;

  override async deleteRoom(roomId: string): Promise<void> {
    await super.deleteRoom(roomId);
    await this.sweep?.();
  }
}

async function setup(
  livekit: FakeLiveKit = new FakeLiveKit(),
): Promise<KickSetup> {
  const h = createHarness({ rooms: { livekit } });
  allow(h, "owner@example.com");
  allow(h, "victim@example.com");

  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  const owner = await login(h, "owner@example.com", { sub: "sub-owner" });
  const victim = await login(h, "victim@example.com", { sub: "sub-victim" });
  if (
    admin.cookie === null ||
    owner.cookie === null ||
    victim.cookie === null
  ) {
    throw new Error("all logins must succeed");
  }
  const adminRow = userByName(h, ADMIN_EMAIL);
  const ownerRow = userByName(h, "owner@example.com");
  const victimRow = userByName(h, "victim@example.com");
  if (
    adminRow === undefined ||
    ownerRow === undefined ||
    victimRow === undefined
  ) {
    throw new Error("user rows must exist after login");
  }

  const room = await createRoomAs(h, owner.cookie, "Ride");
  return {
    h,
    livekit,
    adminCookie: admin.cookie,
    ownerCookie: owner.cookie,
    victimCookie: victim.cookie,
    adminId: adminRow.id,
    ownerId: ownerRow.id,
    victimId: victimRow.id,
    roomId: room.id,
  };
}

function kickRows(h: Harness) {
  return h.db
    .select()
    .from(auditEntries)
    .where(eq(auditEntries.action, "member.kick"))
    .all();
}

describe("kick authorization and side effects", () => {
  test("the owner and an admin may kick; a member and the owner target are refused", async () => {
    const {
      h,
      livekit,
      adminCookie,
      ownerCookie,
      victimCookie,
      ownerId,
      victimId,
      roomId,
    } = await setup();
    try {
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);

      const byOwner = await mutate(
        h,
        `/rooms/${roomId}/members/${victimId}`,
        { method: "DELETE", cookie: ownerCookie },
      );
      expect(byOwner.status).toBe(204);
      expect(livekit.removed).toEqual([{ roomId, identity: victimId }]);
      expect(memberRow(h, roomId, victimId)?.removedAt).not.toBeNull();

      const firstKick = kickRows(h);
      expect(firstKick).toHaveLength(1);
      expect(firstKick[0]?.actorUserId).toBe(ownerId);
      expect(firstKick[0]?.targetType).toBe("user");
      expect(firstKick[0]?.targetId).toBe(victimId);

      // Membership is auto-granted, so the victim can rejoin; an admin (not
      // the owner) may then kick again.
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);
      const byAdmin = await mutate(
        h,
        `/rooms/${roomId}/members/${victimId}`,
        { method: "DELETE", cookie: adminCookie },
      );
      expect(byAdmin.status).toBe(204);
      expect(livekit.removed).toHaveLength(2);
      expect(kickRows(h)).toHaveLength(2);

      // A plain member cannot kick the owner.
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);
      const byMember = await mutate(
        h,
        `/rooms/${roomId}/members/${ownerId}`,
        { method: "DELETE", cookie: victimCookie },
      );
      expect(byMember.status).toBe(403);
      expect(await errorCode(byMember)).toBe("FORBIDDEN");

      // The owner is never a legal kick target, not even for the owner.
      const ownerTarget = await mutate(
        h,
        `/rooms/${roomId}/members/${ownerId}`,
        { method: "DELETE", cookie: ownerCookie },
      );
      expect(ownerTarget.status).toBe(403);
      expect(await errorCode(ownerTarget)).toBe("FORBIDDEN");

      expect(livekit.removed).toHaveLength(2);
      expect(kickRows(h)).toHaveLength(2);
      expect(memberRow(h, roomId, ownerId)?.removedAt).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("kick writes the roster change and audit exactly once", async () => {
    const { h, livekit, ownerCookie, victimCookie, victimId, roomId } =
      await setup();
    try {
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);
      const response = await mutate(
        h,
        `/rooms/${roomId}/members/${victimId}`,
        { method: "DELETE", cookie: ownerCookie },
      );
      expect(response.status).toBe(204);
      expect(auditActions(h).filter((action) => action === "member.kick")).toHaveLength(
        1,
      );
      expect(livekit.removed).toHaveLength(1);
      expect(kickRows(h)).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });
});

describe("room close", () => {
  test("owner close calls DeleteRoom once, audits once and is idempotent", async () => {
    const { h, livekit, ownerCookie, victimCookie, victimId, roomId } =
      await setup();
    try {
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);

      const first = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: ownerCookie,
      });
      expect(first.status).toBe(204);
      expect(livekit.deleted).toEqual([roomId]);

      const closed = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .get();
      expect(closed?.closedAt).not.toBeNull();
      expect(memberRow(h, roomId, victimId)?.removedAt).not.toBeNull();
      expect(auditActions(h).filter((action) => action === "room.delete")).toHaveLength(
        1,
      );

      const second = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: ownerCookie,
      });
      expect(second.status).toBe(204);
      expect(livekit.deleted).toEqual([roomId]);
      expect(auditActions(h).filter((action) => action === "room.delete")).toHaveLength(
        1,
      );
    } finally {
      h.cleanup();
    }
  });

  test("a sweep close during the DeleteRoom await keeps the sweep's close, audit and roster", async () => {
    const livekit = new SweepingDeleteLiveKit();
    const { h, ownerCookie, victimCookie, victimId, roomId } = await setup(
      livekit,
    );
    try {
      expect((await joinAs(h, victimCookie, roomId)).status).toBe(200);
      const sweepNow = h.clock.now();
      h.db
        .update(rooms)
        .set({ emptyAt: new Date(sweepNow - 2 * HOUR_MS) })
        .where(eq(rooms.id, roomId))
        .run();

      livekit.sweep = async () => {
        const report = await closeIdleRooms({
          db: h.db,
          livekit: new FakeLiveKit(),
          now: sweepNow,
        });
        expect(report.closed).toBe(1);
        h.clock.advance(5_000);
      };

      const response = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: ownerCookie,
      });

      expect(response.status).toBe(204);
      expect(livekit.deleted).toEqual([roomId]);
      expect(
        auditActions(h).filter((action) => action === "room.close"),
      ).toHaveLength(1);
      expect(
        auditActions(h).filter((action) => action === "room.delete"),
      ).toHaveLength(0);

      const closed = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .get();
      expect(closed?.closedAt?.getTime()).toBe(sweepNow);
      expect(memberRow(h, roomId, victimId)?.removedAt).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("an admin may close another owner's room; a plain member may not", async () => {
    const { h, livekit, adminCookie, ownerCookie, victimCookie, roomId } =
      await setup();
    try {
      const denied = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: victimCookie,
      });
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe("FORBIDDEN");
      expect(livekit.deleted).toHaveLength(0);

      const allowed = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      expect(allowed.status).toBe(204);
      expect(livekit.deleted).toEqual([roomId]);

      // The owner can still see the room is closed but cannot reopen it.
      const asOwner = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: ownerCookie,
      });
      expect(asOwner.status).toBe(204);
      expect(livekit.deleted).toEqual([roomId]);
    } finally {
      h.cleanup();
    }
  });
});
