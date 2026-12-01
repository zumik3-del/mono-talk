import { eq } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { uuidv7 } from "../auth/crypto";
import { rooms } from "./schema";
import type * as schema from "./schema";

export const MAIN_ROOM_DEFAULT_NAME = "Main room";

export interface MainRoomSeedResult {
  readonly seeded: boolean;
  readonly roomId: string;
}

export function ensureMainRoom(
  db: BunSQLiteDatabase<typeof schema>,
  now: Date = new Date(),
): MainRoomSeedResult {
  const existing = db
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.kind, "main"))
    .limit(1)
    .get();
  if (existing !== undefined) {
    return { seeded: false, roomId: existing.id };
  }

  const id = uuidv7(now.getTime());
  const inserted = db
    .insert(rooms)
    .values({
      id,
      name: MAIN_ROOM_DEFAULT_NAME,
      kind: "main",
      ownerUserId: null,
      createdAt: now,
      updatedAt: now,
      emptyAt: null,
      closedAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: rooms.id })
    .all();
  if (inserted.length > 0) {
    return { seeded: true, roomId: id };
  }

  const seeded = db
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.kind, "main"))
    .limit(1)
    .get();
  if (seeded === undefined) {
    throw new Error("main room is missing after a conflicting insert");
  }
  return { seeded: false, roomId: seeded.id };
}
