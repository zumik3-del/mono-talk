import { sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { allowedEmails, users } from "./schema";
import type * as schema from "./schema";

export interface AdminBootstrapResult {
  /** True when the bootstrap allowlist row was inserted by this call. */
  readonly allowlistInserted: boolean;
  /** Number of user rows whose admin flag was recomputed. */
  readonly usersChecked: number;
}

/**
 * Boot-time admin bootstrap (design §3.3).
 *
 * Idempotent by construction:
 * - `allowed_emails[ADMIN_EMAIL]` is inserted with `source = 'bootstrap'` only
 *   when absent, so restarting never duplicates or rewrites provenance;
 * - every user's `is_admin` is recomputed from `ADMIN_EMAIL` (invariant I3).
 *
 * Deleting the bootstrap row is the documented lock-out escape hatch: the next
 * boot recreates it.
 */
export function ensureAdminBootstrap(
  db: BunSQLiteDatabase<typeof schema>,
  adminEmail: string,
  now: Date = new Date(),
): AdminBootstrapResult {
  const email = adminEmail.trim().toLowerCase();
  if (email.length === 0) {
    throw new Error("admin email must not be empty");
  }

  return db.transaction((tx) => {
    const inserted = tx
      .insert(allowedEmails)
      .values({ email, source: "bootstrap", createdAt: now })
      .onConflictDoNothing()
      .returning({ email: allowedEmails.email })
      .all();

    const updated = tx
      .update(users)
      .set({
        isAdmin: sql`case when ${users.email} = ${email} then 1 else 0 end`,
      })
      .returning({ id: users.id })
      .all();

    return {
      allowlistInserted: inserted.length > 0,
      usersChecked: updated.length,
    };
  });
}
