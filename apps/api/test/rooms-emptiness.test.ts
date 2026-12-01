import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { LIVEKIT_WEBHOOK_PATH } from "../src/rooms";
import { rooms } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  T0,
  allow,
  createHarness,
  login,
  mutate,
  type Harness,
} from "./support/auth";
import {
  FakeLiveKit,
  FakeWebhookVerifier,
  createRoomAs,
  joinAs,
  postWebhook,
  userByName,
  webhookBody,
} from "./support/rooms";

interface EmptinessSetup {
  readonly h: Harness;
  readonly livekit: FakeLiveKit;
  readonly verifier: FakeWebhookVerifier;
  readonly adminCookie: string;
  readonly memberId: string;
  readonly roomId: string;
}

async function setupCommittedRoom(): Promise<EmptinessSetup> {
  const livekit = new FakeLiveKit();
  const verifier = new FakeWebhookVerifier();
  const h = createHarness({
    rooms: { livekit, webhookVerifier: verifier },
    csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
  });
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  await login(h, "rider@example.com", { sub: "sub-rider" });
  if (admin.cookie === null) {
    throw new Error("login must succeed");
  }
  const member = userByName(h, "rider@example.com");
  if (member === undefined) {
    throw new Error("member row must exist");
  }
  const room = await createRoomAs(h, admin.cookie, "Ride");
  return {
    h,
    livekit,
    verifier,
    adminCookie: admin.cookie,
    memberId: member.id,
    roomId: room.id,
  };
}

function emptyAtOf(h: Harness, roomId: string): number | null {
  return (
    h.db.select().from(rooms).where(eq(rooms.id, roomId)).get()?.emptyAt?.getTime() ??
    null
  );
}

function setEmptyAt(h: Harness, roomId: string, value: number | null): void {
  h.db
    .update(rooms)
    .set({ emptyAt: value === null ? null : new Date(value) })
    .where(eq(rooms.id, roomId))
    .run();
}

describe("room emptiness from the request path", () => {
  test("POST /rooms starts the room empty with empty_at equal to created_at", async () => {
    const { h, roomId } = await setupCommittedRoom();
    try {
      const row = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .get();
      expect(row?.emptyAt).not.toBeNull();
      expect(row?.emptyAt?.getTime()).toBe(row?.createdAt.getTime());
    } finally {
      h.cleanup();
    }
  });

  test("join clears empty_at", async () => {
    const { h, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 5_000);
      const member = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (member.cookie === null) {
        throw new Error("login must succeed");
      }

      const response = await joinAs(h, member.cookie, roomId);
      expect(response.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("POST /leave writes no emptiness", async () => {
    const { h, adminCookie, roomId } = await setupCommittedRoom();
    try {
      h.clock.advance(5_000);
      const response = await mutate(h, `/rooms/${roomId}/leave`, {
        method: "POST",
        cookie: adminCookie,
      });
      expect(response.status).toBe(204);
      expect(emptyAtOf(h, roomId)).toBe(T0);
    } finally {
      h.cleanup();
    }
  });
});

describe("room emptiness from webhooks", () => {
  test("participant_joined clears empty_at", async () => {
    const { h, verifier, memberId, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 5_000);
      verifier.event = {
        id: "evt-joined-1",
        type: "participant_joined",
        roomId,
        participantIdentity: memberId,
        participantCount: 1,
      };
      const response = await postWebhook(
        h,
        webhookBody({ id: "evt-joined-1", type: "participant_joined" }),
        "Bearer webhook",
      );
      expect(response.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("participant_left with a non-zero count leaves empty_at alone", async () => {
    const { h, verifier, memberId, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 5_000);
      h.clock.advance(1_000);
      verifier.event = {
        id: "evt-left-1",
        type: "participant_left",
        roomId,
        participantIdentity: memberId,
        participantCount: 3,
      };
      const response = await postWebhook(
        h,
        webhookBody({ id: "evt-left-1", type: "participant_left" }),
        "Bearer webhook",
      );
      expect(response.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBe(T0 - 5_000);
    } finally {
      h.cleanup();
    }
  });

  test("participant_left with a zero count stamps an empty room and keeps an earlier stamp", async () => {
    const { h, verifier, memberId, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, null);
      h.clock.advance(2_000);
      verifier.event = {
        id: "evt-left-empty-1",
        type: "participant_left",
        roomId,
        participantIdentity: memberId,
        participantCount: 0,
      };
      const stamped = await postWebhook(
        h,
        webhookBody({ id: "evt-left-empty-1", type: "participant_left" }),
        "Bearer webhook",
      );
      expect(stamped.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBe(h.clock.now());

      setEmptyAt(h, roomId, T0 - 10_000);
      h.clock.advance(3_000);
      verifier.event = {
        id: "evt-left-empty-2",
        type: "participant_left",
        roomId,
        participantIdentity: memberId,
        participantCount: 0,
      };
      const kept = await postWebhook(
        h,
        webhookBody({ id: "evt-left-empty-2", type: "participant_left" }),
        "Bearer webhook",
      );
      expect(kept.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBe(T0 - 10_000);
    } finally {
      h.cleanup();
    }
  });

  test("participant_left without a participant count writes nothing", async () => {
    const { h, verifier, memberId, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 5_000);
      h.clock.advance(1_000);
      verifier.event = {
        id: "evt-left-null-1",
        type: "participant_left",
        roomId,
        participantIdentity: memberId,
        participantCount: null,
      };
      const response = await postWebhook(
        h,
        webhookBody({ id: "evt-left-null-1", type: "participant_left" }),
        "Bearer webhook",
      );
      expect(response.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBe(T0 - 5_000);
    } finally {
      h.cleanup();
    }
  });

  test("room_finished keeps the earlier empty_at stamp", async () => {
    const { h, verifier, roomId } = await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 10_000);
      h.clock.advance(5_000);
      verifier.event = {
        id: "evt-finished-1",
        type: "room_finished",
        roomId,
        participantIdentity: null,
        participantCount: null,
      };
      const response = await postWebhook(
        h,
        webhookBody({ id: "evt-finished-1", type: "room_finished" }),
        "Bearer webhook",
      );
      expect(response.status).toBe(200);
      expect(emptyAtOf(h, roomId)).toBe(T0 - 10_000);
    } finally {
      h.cleanup();
    }
  });

  test("a late webhook for a closed room writes nothing", async () => {
    const { h, verifier, adminCookie, memberId, roomId } =
      await setupCommittedRoom();
    try {
      setEmptyAt(h, roomId, T0 - 10_000);
      const closed = await mutate(h, `/rooms/${roomId}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      expect(closed.status).toBe(204);
      const closedAt = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .get()?.closedAt?.getTime();
      expect(closedAt).not.toBeNull();

      h.clock.advance(1_000);
      const lateEvents = [
        {
          id: "evt-late-joined",
          type: "participant_joined" as const,
          participantIdentity: memberId,
          participantCount: 1,
        },
        {
          id: "evt-late-left",
          type: "participant_left" as const,
          participantIdentity: memberId,
          participantCount: 0,
        },
        {
          id: "evt-late-finished",
          type: "room_finished" as const,
          participantIdentity: null,
          participantCount: null,
        },
      ];
      for (const event of lateEvents) {
        verifier.event = { ...event, roomId };
        const response = await postWebhook(
          h,
          webhookBody({ id: event.id, type: event.type }),
          "Bearer webhook",
        );
        expect(response.status).toBe(200);
      }

      const row = h.db
        .select()
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .get();
      expect(row?.emptyAt?.getTime()).toBe(T0 - 10_000);
      expect(row?.closedAt?.getTime()).toBe(closedAt ?? -1);
    } finally {
      h.cleanup();
    }
  });
});
