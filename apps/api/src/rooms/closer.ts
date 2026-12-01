import { and, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import {
  ROOM_IDLE_CLOSE_AFTER_MS,
  ROOM_IDLE_SWEEP_BATCH,
} from "@mono-talk/shared";
import { writeAudit } from "../auth/audit";
import { rooms } from "../db/schema";
import type * as schema from "../db/schema";
import { silentLogger, type Logger } from "../logging";
import {
  isNotFound,
  LiveKitTimeoutError,
  type LiveKitService,
} from "./livekit";
import type { OccupancyCache } from "./occupancy";

type Database = BunSQLiteDatabase<typeof schema>;

const VERIFY_CONCURRENCY = 4;

export interface IdleRoomSweepDeps {
  readonly db: Database;
  readonly livekit: LiveKitService | null;
  readonly now: number;
  readonly logger?: Logger;
  readonly batch?: number;
  readonly occupancy?: OccupancyCache;
}

export interface IdleRoomSweepReport {
  readonly candidates: number;
  readonly closed: number;
  readonly emptied: number;
  readonly repaired: number;
  readonly unverifiable: number;
  readonly skipped: "no_livekit" | null;
}

interface Candidate {
  readonly id: string;
  readonly emptyAt: Date | null;
}

interface Counters {
  closed: number;
  emptied: number;
  repaired: number;
  unverifiable: number;
}

export async function closeIdleRooms(
  deps: IdleRoomSweepDeps,
): Promise<IdleRoomSweepReport> {
  const { db, livekit, now } = deps;
  const logger = deps.logger ?? silentLogger;
  const batch = deps.batch ?? ROOM_IDLE_SWEEP_BATCH;
  const cutoff = now - ROOM_IDLE_CLOSE_AFTER_MS;
  const evidence = sql`coalesce(${rooms.emptyAt}, ${rooms.createdAt})`;

  const rows = db
    .select({ id: rooms.id, emptyAt: rooms.emptyAt })
    .from(rooms)
    .where(
      and(
        eq(rooms.kind, "event"),
        isNull(rooms.closedAt),
        sql`${evidence} < ${cutoff}`,
      ),
    )
    .orderBy(sql`${evidence} asc`)
    .limit(batch)
    .all();

  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) {
      continue;
    }
    seen.add(row.id);
    candidates.push({ id: row.id, emptyAt: row.emptyAt });
  }

  if (livekit === null) {
    return {
      candidates: candidates.length,
      closed: 0,
      emptied: 0,
      repaired: 0,
      unverifiable: 0,
      skipped: "no_livekit",
    };
  }

  const counters: Counters = {
    closed: 0,
    emptied: 0,
    repaired: 0,
    unverifiable: 0,
  };
  const verifiedLiveKit = livekit;

  async function sweepCandidate(candidate: Candidate): Promise<void> {
    let participantCount: number;
    try {
      participantCount = (
        await verifiedLiveKit.listParticipants(candidate.id)
      ).length;
    } catch (error) {
      if (!isNotFound(error)) {
        counters.unverifiable += 1;
        logger.warn("rooms.idle_verify_unavailable", {
          roomId: candidate.id,
          timedOut: error instanceof LiveKitTimeoutError,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      participantCount = 0;
    }

    if (participantCount > 0) {
      if (candidate.emptyAt === null) {
        return;
      }
      const cleared = db
        .update(rooms)
        .set({ emptyAt: null })
        .where(and(eq(rooms.id, candidate.id), isNull(rooms.closedAt)))
        .returning({ id: rooms.id })
        .all();
      if (cleared.length > 0) {
        counters.repaired += 1;
        logger.info("rooms.idle_repaired", {
          roomId: candidate.id,
          previousEmptyAt: candidate.emptyAt.getTime(),
          emptyAt: null,
        });
      }
      return;
    }

    if (candidate.emptyAt === null) {
      const stamped = db
        .update(rooms)
        .set({ emptyAt: new Date(now) })
        .where(and(eq(rooms.id, candidate.id), isNull(rooms.closedAt)))
        .returning({ id: rooms.id })
        .all();
      if (stamped.length > 0) {
        counters.emptied += 1;
        logger.info("rooms.idle_repaired", {
          roomId: candidate.id,
          previousEmptyAt: null,
          emptyAt: now,
        });
      }
      return;
    }

    const observedEmptyAt = candidate.emptyAt;
    const closed = db.transaction((tx) => {
      const updated = tx
        .update(rooms)
        .set({ closedAt: new Date(now), updatedAt: new Date(now) })
        .where(
          and(
            eq(rooms.id, candidate.id),
            isNull(rooms.closedAt),
            eq(rooms.emptyAt, observedEmptyAt),
          ),
        )
        .returning({ id: rooms.id })
        .all();
      if (updated.length === 0) {
        return false;
      }
      writeAudit(tx, {
        actorUserId: null,
        action: "room.close",
        targetType: "room",
        targetId: candidate.id,
        meta: {
          reason: "idle",
          emptyAt: observedEmptyAt.getTime(),
          observedParticipants: 0,
        },
        now,
      });
      return true;
    });

    if (closed) {
      deps.occupancy?.delete(candidate.id);
      counters.closed += 1;
    }
  }

  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      const candidate = candidates[index];
      if (candidate === undefined) {
        return;
      }
      await sweepCandidate(candidate);
    }
  }
  const workers = Array.from(
    { length: Math.min(VERIFY_CONCURRENCY, candidates.length) },
    () => worker(),
  );
  await Promise.all(workers);

  return {
    candidates: candidates.length,
    closed: counters.closed,
    emptied: counters.emptied,
    repaired: counters.repaired,
    unverifiable: counters.unverifiable,
    skipped: null,
  };
}
