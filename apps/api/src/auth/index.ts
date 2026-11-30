import { Elysia } from "elysia";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { ApiConfig } from "../config";
import type * as schema from "../db/schema";

/**
 * Dependencies the auth plugin receives from app.ts. Adding a field here is an
 * app.ts change; the OAuth, session and admin routes themselves live in this
 * directory and are owned by the auth task.
 */
export interface AuthRoutesDependencies {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly config: ApiConfig;
}

/**
 * Auth, session and admin routes (design §6, §11.2).
 *
 * Intentionally empty in this task: registration exists so the auth task edits
 * only this directory. Routes are added with `bun run`-time dependencies from
 * `AuthRoutesDependencies`.
 */
export function authRoutes(_deps: AuthRoutesDependencies) {
  return new Elysia({ name: "mono-talk-auth" });
}
