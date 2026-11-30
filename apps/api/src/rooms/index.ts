import { Elysia } from "elysia";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { ApiConfig } from "../config";
import type * as schema from "../db/schema";

/**
 * Dependencies the rooms plugin receives from app.ts. Adding a field here is an
 * app.ts change; the room, join and webhook routes themselves live in this
 * directory and are owned by the rooms task.
 */
export interface RoomsRoutesDependencies {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly config: ApiConfig;
}

/**
 * Room, membership, join and LiveKit webhook routes (design §7).
 *
 * Intentionally empty in this task: registration exists so the rooms task edits
 * only this directory.
 */
export function roomsRoutes(_deps: RoomsRoutesDependencies) {
  return new Elysia({ name: "mono-talk-rooms" });
}
