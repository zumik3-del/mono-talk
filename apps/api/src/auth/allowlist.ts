import { eq } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { allowedEmails } from "../db/schema";
import type * as schema from "../db/schema";

/** Emails are stored and compared case-insensitively (design §3.1). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Loose RFC-ish check; Google has already validated the login address. */
export function isValidEmail(email: string): boolean {
  if (email.length < 3 || email.length > 320) {
    return false;
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** True when the lowercased email has an allowlist row (invariant I1). */
export function isAllowlisted(
  db: BunSQLiteDatabase<typeof schema>,
  email: string,
): boolean {
  const row = db
    .select({ email: allowedEmails.email })
    .from(allowedEmails)
    .where(eq(allowedEmails.email, normalizeEmail(email)))
    .limit(1)
    .get();
  return row !== undefined;
}
