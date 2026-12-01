import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { Elysia } from "elysia";
import { Type } from "@sinclair/typebox";
import {
  ApiError,
  CreateRoomRequestSchema,
  JoinResponseSchema,
  MAX_PARTICIPANTS,
  OCCUPANCY_CACHE_TTL_MS,
  RATE_LIMITS,
  RenameRoomRequestSchema,
  ROOM_NAME_MAX_LENGTH,
  ROOM_NAME_MIN_LENGTH,
  RoomDetailSchema,
  RoomMemberSummarySchema,
  RoomSummarySchema,
  type JoinResponse,
  type Participant,
  type RoomDetail,
  type RoomMemberSummary,
  type RoomSummary,
} from "@mono-talk/shared";
import type { ApiConfig } from "../config";
import type * as schema from "../db/schema";
import { roomMembers, rooms, users, webhookEvents } from "../db/schema";
import { isAllowlisted } from "../auth/allowlist";
import { writeAudit } from "../auth/audit";
import type { Clock } from "../auth/clock";
import { uuidv7 } from "../auth/crypto";
import type { HeaderBag, RequestAuthenticator } from "../auth/guard";
import { FixedWindowRateLimiter } from "../auth/rate-limit";
import { createLogger, type Logger } from "../logging";
import { OccupancyCache } from "./occupancy";
import {
  isNotFound,
  LiveKitTimeoutError,
  removeParticipantWithRetry,
  type LiveKitDeadlineOptions,
  type LiveKitParticipant,
  type LiveKitService,
  type LiveKitWebhookEvent,
  type LiveKitWebhookVerifier,
} from "./livekit";

export {
  assertProductionLiveKit,
  createLiveKitRevocationHook,
  createLiveKitService,
  createLiveKitWebhookVerifier,
  LIVEKIT_REQUEST_TIMEOUT_MS,
  LIVEKIT_TOKEN_TIMEOUT_MS,
  REMOVE_PARTICIPANT_TIMEOUT_MS,
  removeParticipantWithRetry,
  withLiveKitDeadlines,
  withRemoveParticipantDeadline,
} from "./livekit";
export type {
  LiveKitDeadlineOptions,
  LiveKitParticipant,
  LiveKitService,
  LiveKitWebhookEvent,
  LiveKitWebhookVerifier,
} from "./livekit";

/** Exact path of the LiveKit callback; registered through createApp's CSRF seam. */
export const LIVEKIT_WEBHOOK_PATH = "/livekit/webhook";

export type RoomRow = typeof rooms.$inferSelect;

/** Optional overrides app.ts can forward to the rooms plugin (test seams). */
export interface RoomsOverrides {
  readonly livekit?: LiveKitService | null;
  readonly webhookVerifier?: LiveKitWebhookVerifier | null;
  /**
   * Per-call LiveKit deadlines for the resolved service. Tests shorten them so
   * a hanging fake is bounded by the wall clock instead of the 3 s defaults;
   * production leaves this unset.
   */
  readonly livekitDeadlines?: LiveKitDeadlineOptions;
}

/**
 * Dependencies the rooms plugin receives from app.ts.
 *
 * Authentication is the auth plugin's exported authenticator: rooms never
 * re-implements session or allowlist checks. LiveKit is injected so tests run
 * against fakes and no request reaches the network.
 */
export interface RoomsRoutesDependencies {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly config: ApiConfig;
  readonly authenticate: RequestAuthenticator;
  readonly clock: Clock;
  readonly livekit: LiveKitService | null;
  readonly webhookVerifier: LiveKitWebhookVerifier | null;
  readonly logger?: Logger;
  /** Shared cache; app.ts creates one so webhook and reads agree. */
  readonly occupancy?: OccupancyCache;
  /**
   * Shared rate-limit store. app.ts passes the same instance the guard and the
   * auth plugin use, so the join rule is not a separate bucket map; when
   * omitted (rooms-only tests) the plugin builds its own.
   */
  readonly limiter?: FixedWindowRateLimiter;
}

interface RoomAuthContext {
  readonly request: Request;
  readonly set: { readonly headers: HeaderBag };
}

function normaliseRoomName(name: string): string {
  const trimmed = name.trim();
  if (
    trimmed.length < ROOM_NAME_MIN_LENGTH ||
    trimmed.length > ROOM_NAME_MAX_LENGTH
  ) {
    throw new ApiError("VALIDATION_FAILED", [
      {
        path: "/name",
        message: `must be ${ROOM_NAME_MIN_LENGTH}-${ROOM_NAME_MAX_LENGTH} characters after trimming`,
      },
    ]);
  }
  return trimmed;
}

/**
 * Client-facing websocket origin (design §5.3).
 *
 * Return only the origin: livekit-client appends `/rtc` (then `/rtc/v1`)
 * itself, so a path here would make it request `/rtc/rtc` and loop on
 * "v1 RTC path not found". nginx still proxies the `/rtc` path.
 */
function clientLiveKitUrl(config: ApiConfig): string {
  const origin = new URL(config.appOrigin);
  const protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${origin.host}`;
}

function parseParticipantMetadata(
  metadata: string | null,
): { pictureUrl: string | null } {
  if (metadata === null) {
    return { pictureUrl: null };
  }
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== "object" || parsed === null) {
      return { pictureUrl: null };
    }
    const pictureUrl = (parsed as { pictureUrl?: unknown }).pictureUrl;
    return {
      pictureUrl: typeof pictureUrl === "string" ? pictureUrl : null,
    };
  } catch {
    return { pictureUrl: null };
  }
}

function toParticipant(participant: LiveKitParticipant): Participant {
  return {
    identity: participant.identity,
    name: participant.name,
    pictureUrl: parseParticipantMetadata(participant.metadata).pictureUrl,
    isSpeaking: false,
  };
}

/**
 * Maximum number of concurrent LiveKit occupancy reads for `GET /rooms`.
 *
 * The list needs one read per open room, but unbounded fan-out would burst
 * LiveKit with as many calls as there are rooms. Four at a time keeps the
 * fan-out bounded while every call is independently deadlined
 * (`LIVEKIT_REQUEST_TIMEOUT_MS`), so one stalled room degrades to an unknown
 * count instead of stalling or failing the whole list.
 */
const OCCUPANCY_FETCH_CONCURRENCY = 4;

/** Maps `items` through `fn` with at most `limit` calls in flight, preserving order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) {
        return;
      }
      const item = items[index];
      if (item === undefined) {
        return;
      }
      results[index] = await fn(item);
    }
  };
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

/**
 * Room, membership, join and LiveKit webhook routes (design §5.2, §7).
 */
export function roomsRoutes(deps: RoomsRoutesDependencies) {
  const { db, config } = deps;
  const logger = deps.logger ?? createLogger(config.logLevel);
  const occupancy = deps.occupancy ?? new OccupancyCache();
  const livekit = deps.livekit;
  const webhookVerifier = deps.webhookVerifier;
  // One shared store: the guard owns `api`, auth owns the login/admin scopes,
  // and the join rule (20/min/user, design §11.3) uses the same map instead of
  // a private duplicate.
  const limiter = deps.limiter ?? new FixedWindowRateLimiter(deps.clock);

  function findRoom(roomId: string): RoomRow | undefined {
    return db
      .select()
      .from(rooms)
      .where(eq(rooms.id, roomId))
      .limit(1)
      .get();
  }

  function requireRoom(roomId: string): RoomRow {
    const room = findRoom(roomId);
    if (room === undefined) {
      throw new ApiError("NOT_FOUND");
    }
    return room;
  }

  function memberCount(roomId: string): number {
    const row = db
      .select({ count: sql<number>`count(*)` })
      .from(roomMembers)
      .where(
        and(eq(roomMembers.roomId, roomId), isNull(roomMembers.removedAt)),
      )
      .get();
    return row === undefined ? 0 : Number(row.count);
  }

  function isMember(roomId: string, userId: string): boolean {
    const row = db
      .select({ removedAt: roomMembers.removedAt })
      .from(roomMembers)
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          eq(roomMembers.userId, userId),
        ),
      )
      .limit(1)
      .get();
    return row !== undefined && row.removedAt === null;
  }

  function summary(
    room: RoomRow,
    userId: string,
    activeCount: number | null,
  ): RoomSummary {
    return {
      id: room.id,
      name: room.name,
      kind: room.kind === "main" ? "main" : "event",
      ownerUserId: room.ownerUserId,
      memberCount: memberCount(room.id),
      activeCount,
      isMember: isMember(room.id, userId),
      closedAt: room.closedAt?.toISOString() ?? null,
    };
  }

  /** Cached occupancy for the list view; null when LiveKit is unavailable. */
  async function cachedActiveCount(roomId: string): Promise<number | null> {
    const now = deps.clock.now();
    const cached = occupancy.peek(roomId, now, OCCUPANCY_CACHE_TTL_MS);
    if (cached !== null) {
      return cached;
    }
    if (livekit === null) {
      return null;
    }
    try {
      const list = await livekit.listParticipants(roomId);
      occupancy.set(roomId, list.length, now);
      return list.length;
    } catch (error) {
      if (isNotFound(error)) {
        occupancy.set(roomId, 0, now);
        return 0;
      }
      logger.warn("rooms.occupancy_unavailable", {
        roomId,
        // A deadline overrun degrades this room's count to unknown, exactly
        // like any other LiveKit failure; it is tagged for the operator.
        timedOut: error instanceof LiveKitTimeoutError,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Live participant list; null when LiveKit is unavailable. */
  async function liveParticipants(
    roomId: string,
  ): Promise<LiveKitParticipant[] | null> {
    if (livekit === null) {
      return null;
    }
    try {
      const list = await livekit.listParticipants(roomId);
      occupancy.set(roomId, list.length, deps.clock.now());
      return list;
    } catch (error) {
      if (isNotFound(error)) {
        occupancy.set(roomId, 0, deps.clock.now());
        return [];
      }
      logger.warn("rooms.participants_unavailable", {
        roomId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  function authenticate(context: RoomAuthContext) {
    return deps.authenticate(context.request, context.set.headers);
  }

  function touchMember(roomId: string, userId: string, now: number): void {
    db.update(roomMembers)
      .set({ lastSeenAt: new Date(now) })
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          eq(roomMembers.userId, userId),
          isNull(roomMembers.removedAt),
        ),
      )
      .run();
  }

  async function ejectParticipant(
    roomId: string,
    identity: string,
  ): Promise<void> {
    if (livekit === null) {
      return;
    }
    // Bounded retry (design §3.4): a transient LiveKit error must not leave a
    // revoked user connected until the token TTL.
    await removeParticipantWithRetry(livekit, roomId, identity, {
      onFailure: ({ attempt, attempts, error, final }) => {
        logger.warn("rooms.eject_failed", {
          roomId,
          identity,
          attempt,
          attempts,
          final,
          // Same per-call deadline as the revocation hook (see livekit.ts).
          timedOut: error instanceof LiveKitTimeoutError,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  async function handleWebhookEvent(
    event: LiveKitWebhookEvent,
    now: number,
  ): Promise<void> {
    const roomId = event.roomId;
    if (roomId === null) {
      return;
    }

    switch (event.type) {
      case "participant_joined": {
        db.update(rooms)
          .set({ emptyAt: null })
          .where(and(eq(rooms.id, roomId), isNull(rooms.closedAt)))
          .run();

        const identity = event.participantIdentity;
        if (identity === null) {
          return;
        }
        occupancy.adjust(roomId, 1, now);
        touchMember(roomId, identity, now);

        // Backstop (design §3.4): a token minted in the revocation race window
        // is ejected here when the allowlist no longer contains the user.
        const target = db
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, identity))
          .limit(1)
          .get();
        if (target === undefined || !isAllowlisted(db, target.email)) {
          logger.warn("rooms.webhook.not_allowed", { roomId, identity });
          await ejectParticipant(roomId, identity);
        }
        return;
      }
      case "participant_left": {
        const identity = event.participantIdentity;
        if (identity !== null) {
          occupancy.adjust(roomId, -1, now);
          touchMember(roomId, identity, now);
        }
        if (event.participantCount === 0) {
          db.update(rooms)
            .set({ emptyAt: sql`coalesce(${rooms.emptyAt}, ${now})` })
            .where(and(eq(rooms.id, roomId), isNull(rooms.closedAt)))
            .run();
        }
        return;
      }
      case "room_finished": {
        occupancy.delete(roomId);
        db.update(rooms)
          .set({ emptyAt: sql`coalesce(${rooms.emptyAt}, ${now})` })
          .where(and(eq(rooms.id, roomId), isNull(rooms.closedAt)))
          .run();
        db.update(roomMembers)
          .set({ lastSeenAt: new Date(now) })
          .where(
            and(
              eq(roomMembers.roomId, roomId),
              isNull(roomMembers.removedAt),
            ),
          )
          .run();
        return;
      }
      default:
        return;
    }
  }

  return new Elysia({ name: "mono-talk-rooms" })
    // --- Room CRUD -------------------------------------------------------
    .get("/rooms", async (context) => {
      const { user } = authenticate(context);
      const rows = db
        .select()
        .from(rooms)
        .where(isNull(rooms.closedAt))
        .orderBy(
          sql`case ${rooms.kind} when 'main' then 0 else 1 end`,
          desc(rooms.createdAt),
        )
        .all();

      // Bounded fan-out: a stalled room yields null after its own deadline
      // while the remaining rooms still resolve, so the list never hangs on
      // one LiveKit call.
      const activeCounts = await mapWithConcurrency(
        rows,
        OCCUPANCY_FETCH_CONCURRENCY,
        (room) => cachedActiveCount(room.id),
      );
      return rows.map((room, index) =>
        summary(room, user.id, activeCounts[index] ?? null),
      );
    }, { response: Type.Array(RoomSummarySchema) })
    .post(
      "/rooms",
      (context) => {
        const { user } = authenticate(context);
        const name = normaliseRoomName(context.body.name);
        const now = deps.clock.now();
        const id = uuidv7(now);

        db.transaction((tx) => {
          tx.insert(rooms)
            .values({
              id,
              name,
              kind: "event",
              ownerUserId: user.id,
              createdAt: new Date(now),
              updatedAt: new Date(now),
              emptyAt: new Date(now),
              closedAt: null,
            })
            .run();
          tx.insert(roomMembers)
            .values({
              roomId: id,
              userId: user.id,
              role: "owner",
              joinedAt: new Date(now),
              lastSeenAt: new Date(now),
            })
            .run();
        });

        const created = requireRoom(id);
        context.set.status = 201;
        return summary(created, user.id, livekit === null ? null : 0);
      },
      { body: CreateRoomRequestSchema, response: { 201: RoomSummarySchema } },
    )
    .get("/rooms/:roomId", async (context) => {
      const { user } = authenticate(context);
      const room = requireRoom(context.params.roomId);
      const participants = await liveParticipants(room.id);
      const mapped = participants === null ? [] : participants.map(toParticipant);
      return {
        room: summary(
          room,
          user.id,
          participants === null ? null : participants.length,
        ),
        participants: mapped,
      } satisfies RoomDetail;
    }, { response: RoomDetailSchema })
    .patch(
      "/rooms/:roomId",
      async (context) => {
        const { user } = authenticate(context);
        const room = requireRoom(context.params.roomId);
        const isOwner =
          room.ownerUserId !== null && room.ownerUserId === user.id;
        if (!isOwner && !user.isAdmin) {
          throw new ApiError("FORBIDDEN");
        }
        const name = normaliseRoomName(context.body.name);
        const now = deps.clock.now();
        db.update(rooms)
          .set({ name, updatedAt: new Date(now) })
          .where(eq(rooms.id, room.id))
          .run();
        const updated = requireRoom(room.id);
        return summary(
          updated,
          user.id,
          await cachedActiveCount(room.id),
        );
      },
      { body: RenameRoomRequestSchema, response: RoomSummarySchema },
    )
    .delete("/rooms/:roomId", async (context) => {
      const { user } = authenticate(context);
      const room = requireRoom(context.params.roomId);
      if (room.kind === "main") {
        throw new ApiError("CONFLICT");
      }
      if (room.ownerUserId !== user.id && !user.isAdmin) {
        throw new ApiError("FORBIDDEN");
      }

      if (room.closedAt !== null) {
        occupancy.delete(room.id);
        context.set.status = 204;
        return;
      }

      if (livekit !== null) {
        try {
          await livekit.deleteRoom(room.id);
        } catch (error) {
          if (!isNotFound(error)) {
            throw new ApiError("UPSTREAM_UNAVAILABLE");
          }
        }
      }

      const now = deps.clock.now();
      db.transaction((tx) => {
        const closed = tx
          .update(rooms)
          .set({ closedAt: new Date(now), updatedAt: new Date(now) })
          .where(and(eq(rooms.id, room.id), isNull(rooms.closedAt)))
          .returning({ id: rooms.id })
          .all();
        if (closed.length === 0) {
          return;
        }
        tx.update(roomMembers)
          .set({ removedAt: new Date(now), removedByUserId: user.id })
          .where(
            and(
              eq(roomMembers.roomId, room.id),
              isNull(roomMembers.removedAt),
            ),
          )
          .run();
        writeAudit(tx, {
          actorUserId: user.id,
          action: "room.delete",
          targetType: "room",
          targetId: room.id,
          meta: { name: room.name },
          now,
        });
      });
      occupancy.delete(room.id);
      context.set.status = 204;
    })
    // --- Join / leave ----------------------------------------------------
    .post("/rooms/:roomId/join", async (context): Promise<JoinResponse> => {
      const { user } = authenticate(context);
      const rate = limiter.hit("join", user.id, RATE_LIMITS.join);
      if (!rate.allowed) {
        context.set.headers["retry-after"] = String(rate.retryAfterSeconds);
        throw new ApiError("RATE_LIMITED");
      }

      const room = requireRoom(context.params.roomId);
      if (room.closedAt !== null) {
        throw new ApiError("ROOM_CLOSED");
      }
      if (livekit === null) {
        throw new ApiError("UPSTREAM_UNAVAILABLE");
      }

      const participants = (await liveParticipants(room.id)) ?? [];
      // A refresh from a participant who is already connected must not be
      // rejected by their own slot (idempotent join, design §7.2).
      const selfPresent = participants.some(
        (participant) => participant.identity === user.id,
      );
      const otherCount = participants.length - (selfPresent ? 1 : 0);
      if (otherCount >= MAX_PARTICIPANTS) {
        throw new ApiError("ROOM_FULL");
      }

      const now = deps.clock.now();
      db.insert(roomMembers)
        .values({
          roomId: room.id,
          userId: user.id,
          role: "member",
          joinedAt: new Date(now),
          lastSeenAt: new Date(now),
        })
        .onConflictDoUpdate({
          target: [roomMembers.roomId, roomMembers.userId],
          set: {
            removedAt: null,
            removedByUserId: null,
            lastSeenAt: new Date(now),
          },
        })
        .run();

      try {
        await livekit.createRoom(room.id);
      } catch (error) {
        logger.warn("rooms.create_room_failed", {
          roomId: room.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ApiError("UPSTREAM_UNAVAILABLE");
      }

      db.update(rooms)
        .set({ emptyAt: null })
        .where(and(eq(rooms.id, room.id), isNull(rooms.closedAt)))
        .run();

      const current = requireRoom(room.id);
      if (current.closedAt !== null) {
        try {
          await livekit.deleteRoom(room.id);
        } catch (error) {
          if (!isNotFound(error)) {
            logger.warn("rooms.delete_room_failed", {
              roomId: room.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        throw new ApiError("ROOM_CLOSED");
      }

      const role = room.ownerUserId === user.id ? "owner" : "member";
      let minted;
      try {
        minted = await livekit.mintToken({
          identity: user.id,
          roomId: room.id,
          name: user.name,
          pictureUrl: user.pictureUrl,
          role,
        });
      } catch (error) {
        logger.warn("rooms.mint_token_failed", {
          roomId: room.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ApiError("UPSTREAM_UNAVAILABLE");
      }

      return {
        token: minted.token,
        url: clientLiveKitUrl(config),
        expiresAt: new Date(minted.expiresAt).toISOString(),
        room: summary(room, user.id, participants.length),
        participants: participants.map(toParticipant),
      } satisfies JoinResponse;
    }, { response: JoinResponseSchema })
    .post("/rooms/:roomId/leave", (context) => {
      const { user } = authenticate(context);
      const room = requireRoom(context.params.roomId);
      touchMember(room.id, user.id, deps.clock.now());
      context.set.status = 204;
    })
    // --- Roster / kick ---------------------------------------------------
    .get("/rooms/:roomId/members", (context) => {
      authenticate(context);
      const room = requireRoom(context.params.roomId);
      const rows = db
        .select({
          userId: roomMembers.userId,
          name: users.name,
          pictureUrl: users.pictureUrl,
          role: roomMembers.role,
          joinedAt: roomMembers.joinedAt,
          lastSeenAt: roomMembers.lastSeenAt,
        })
        .from(roomMembers)
        .innerJoin(users, eq(users.id, roomMembers.userId))
        .where(
          and(
            eq(roomMembers.roomId, room.id),
            isNull(roomMembers.removedAt),
          ),
        )
        .orderBy(roomMembers.joinedAt)
        .all();

      return rows.map((row): RoomMemberSummary => ({
        userId: row.userId,
        name: row.name,
        pictureUrl: row.pictureUrl,
        role: row.role === "owner" ? "owner" : "member",
        joinedAt: row.joinedAt.toISOString(),
        lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
      }));
    }, { response: Type.Array(RoomMemberSummarySchema) })
    .delete("/rooms/:roomId/members/:userId", async (context) => {
      const { user } = authenticate(context);
      const room = requireRoom(context.params.roomId);
      if (room.ownerUserId !== user.id && !user.isAdmin) {
        throw new ApiError("FORBIDDEN");
      }
      const targetUserId = context.params.userId;
      if (targetUserId === room.ownerUserId) {
        throw new ApiError("FORBIDDEN");
      }

      const membership = db
        .select({ userId: roomMembers.userId })
        .from(roomMembers)
        .where(
          and(
            eq(roomMembers.roomId, room.id),
            eq(roomMembers.userId, targetUserId),
          ),
        )
        .limit(1)
        .get();
      if (membership === undefined) {
        throw new ApiError("NOT_FOUND");
      }

      if (livekit !== null) {
        try {
          await livekit.removeParticipant(room.id, targetUserId);
        } catch (error) {
          if (!isNotFound(error)) {
            throw new ApiError("UPSTREAM_UNAVAILABLE");
          }
        }
      }

      const now = deps.clock.now();
      db.transaction((tx) => {
        tx.update(roomMembers)
          .set({ removedAt: new Date(now), removedByUserId: user.id })
          .where(
            and(
              eq(roomMembers.roomId, room.id),
              eq(roomMembers.userId, targetUserId),
            ),
          )
          .run();
        writeAudit(tx, {
          actorUserId: user.id,
          action: "member.kick",
          targetType: "user",
          targetId: targetUserId,
          meta: { roomId: room.id },
          now,
        });
      });
      occupancy.delete(room.id);
      context.set.status = 204;
    })
    // --- LiveKit webhook -------------------------------------------------
    .post(LIVEKIT_WEBHOOK_PATH, async (context) => {
      if (webhookVerifier === null) {
        throw new ApiError("UPSTREAM_UNAVAILABLE");
      }
      const body = await context.request.text();
      const authorization = context.request.headers.get("authorization");

      let event: LiveKitWebhookEvent;
      try {
        event = await webhookVerifier.verify(body, authorization);
      } catch (error) {
        logger.warn("rooms.webhook_rejected", {
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ApiError("UNAUTHENTICATED");
      }

      const now = deps.clock.now();
      const inserted = db
        .insert(webhookEvents)
        .values({ eventId: event.id, receivedAt: new Date(now) })
        .onConflictDoNothing()
        .returning({ eventId: webhookEvents.eventId })
        .all();
      if (inserted.length === 0) {
        // Duplicate delivery: acknowledged without side effects (design §4.3).
        return { ok: true, duplicate: true };
      }

      try {
        await handleWebhookEvent(event, now);
      } catch (error) {
        // Let LiveKit retry: forget the id so the retry is processed again.
        db.delete(webhookEvents)
          .where(eq(webhookEvents.eventId, event.id))
          .run();
        throw error;
      }

      return { ok: true, duplicate: false };
    });
}
