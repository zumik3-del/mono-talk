import { describe, expect, test } from "bun:test";
import { roomMembers } from "../src/db/schema";
import { MAX_PARTICIPANTS } from "@mono-talk/shared";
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
  createRoomAs,
  joinAs,
  joinBody,
  memberRow,
  userByName,
} from "./support/rooms";

interface SignedInRooms {
  readonly h: Harness;
  readonly livekit: FakeLiveKit;
  readonly adminCookie: string;
  readonly memberCookie: string;
  readonly memberId: string;
  readonly roomId: string;
}

async function setup(): Promise<SignedInRooms> {
  const livekit = new FakeLiveKit();
  const h = createHarness({ rooms: { livekit } });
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
  return {
    h,
    livekit,
    adminCookie: admin.cookie,
    memberCookie: member.cookie,
    memberId: memberRow.id,
    roomId: room.id,
  };
}

function otherParticipants(count: number, prefix = "other"): Array<{
  identity: string;
  name: string;
  metadata: string | null;
}> {
  return Array.from({ length: count }, (_, index) => ({
    identity: `${prefix}-${index}`,
    name: `${prefix} ${index}`,
    metadata: null,
  }));
}

describe("room join", () => {
  test("join upserts one membership row and a self re-join refreshes it", async () => {
    const { h, livekit, memberCookie, memberId, roomId } = await setup();
    try {
      const first = await joinAs(h, memberCookie, roomId);
      expect(first.status).toBe(200);

      const rowsAfterFirst = h.db.select().from(roomMembers).all();
      const memberAfterFirst = memberRow(h, roomId, memberId);
      expect(memberAfterFirst).toBeDefined();
      expect(memberAfterFirst?.role).toBe("member");
      expect(memberAfterFirst?.removedAt).toBeNull();
      expect(rowsAfterFirst.filter((row) => row.userId === memberId)).toHaveLength(
        1,
      );
      expect(first.headers.get("content-type")).toContain("application/json");

      h.clock.advance(1_000);
      const second = await joinAs(h, memberCookie, roomId);
      expect(second.status).toBe(200);

      const rowsAfterSecond = h.db.select().from(roomMembers).all();
      const memberAfterSecond = memberRow(h, roomId, memberId);
      // The (room_id, user_id) primary key means a refresh cannot add a slot.
      expect(rowsAfterSecond.filter((row) => row.userId === memberId)).toHaveLength(
        1,
      );
      expect(memberAfterSecond?.joinedAt.getTime()).toBe(
        memberAfterFirst?.joinedAt.getTime() ?? -1,
      );
      expect(memberAfterSecond?.lastSeenAt?.getTime()).toBe(
        h.clock.now(),
      );
      expect(livekit.mintInputs).toHaveLength(2);
      expect(livekit.mintInputs[1]?.identity).toBe(memberId);
    } finally {
      h.cleanup();
    }
  });

  test("join hands out the websocket origin so the SDK appends /rtc exactly once", async () => {
    const { h, memberCookie, roomId } = await setup();
    try {
      const response = await joinAs(h, memberCookie, roomId);
      expect(response.status).toBe(200);
      const body = await joinBody(response);

      const joined = new URL(body.url);
      expect(joined.protocol).toBe("wss:");
      expect(joined.host).toBe(new URL(h.config.appOrigin).host);
      // Origin only: a path already carrying /rtc would become /rtc/rtc,
      // because livekit-client appends /rtc (then /rtc/v1) itself.
      expect(joined.pathname).toBe("/");
      expect(joined.search).toBe("");
      expect(joined.hash).toBe("");

      // Mirror livekit-client's createV0RtcUrl: append "rtc" to the pathname.
      const rtc = new URL(body.url);
      rtc.pathname = `${rtc.pathname.endsWith("/") ? rtc.pathname : `${rtc.pathname}/`}rtc`;
      expect(rtc.pathname).toBe("/rtc");
      expect(rtc.pathname.split("/").filter(Boolean)).toEqual(["rtc"]);
    } finally {
      h.cleanup();
    }
  });

  test("join refuses a 16th participant with ROOM_FULL", async () => {
    const { h, livekit, memberCookie, memberId, roomId } = await setup();
    try {
      livekit.participants = otherParticipants(MAX_PARTICIPANTS);

      const response = await joinAs(h, memberCookie, roomId);
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe("ROOM_FULL");
      // The capacity pre-check runs before the membership upsert and CreateRoom.
      expect(memberRow(h, roomId, memberId)).toBeUndefined();
      expect(livekit.created).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("the 15th participant is allowed and a present participant can refresh at the cap", async () => {
    const { h, livekit, memberCookie, memberId, roomId } = await setup();
    try {
      // Fourteen others leave exactly one free slot for this user.
      livekit.participants = otherParticipants(MAX_PARTICIPANTS - 1);
      const fifteenth = await joinAs(h, memberCookie, roomId);
      expect(fifteenth.status).toBe(200);

      // Re-join while the room is at 15 including this user: the self slot is
      // exempt from the pre-check, so a token refresh is not ROOM_FULL.
      livekit.participants = [
        { identity: memberId, name: "Rider", metadata: null },
        ...otherParticipants(MAX_PARTICIPANTS - 1),
      ];
      const refresh = await joinAs(h, memberCookie, roomId);
      expect(refresh.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  test("join on a closed room returns ROOM_CLOSED without a side effect", async () => {
    const { h, livekit, adminCookie, memberCookie, memberId, roomId } =
      await setup();
    try {
      const closed = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      expect(closed.status).toBe(204);

      const response = await joinAs(h, memberCookie, roomId);
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe("ROOM_CLOSED");
      expect(memberRow(h, roomId, memberId)).toBeUndefined();
      expect(livekit.created).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
