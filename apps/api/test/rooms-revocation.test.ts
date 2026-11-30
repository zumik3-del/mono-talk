import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEntries, sessions } from "../src/db/schema";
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

interface RevocationSetup {
  readonly h: Harness;
  readonly livekit: FakeLiveKit;
  readonly adminCookie: string;
  readonly memberCookie: string;
  readonly memberId: string;
  readonly roomId: string;
}

/** The app builds the real LiveKit revocation hook over the fake service. */
async function setup(): Promise<RevocationSetup> {
  const livekit = new FakeLiveKit();
  const h = createHarness({ rooms: { livekit }, useRealRevocation: true });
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
