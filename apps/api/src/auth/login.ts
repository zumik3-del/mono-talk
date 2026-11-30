import { and, eq, ne } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { ApiConfig } from "../config";
import { allowedEmails, sessions, users } from "../db/schema";
import type * as schema from "../db/schema";
import { normalizeEmail } from "./allowlist";
import { uuidv7 } from "./crypto";
import type { GoogleIdentityClaims } from "./google";
import type { UserRow } from "./sessions";

export type LoginOutcome =
  | { readonly kind: "ok"; readonly user: UserRow }
  | { readonly kind: "email_unverified" }
  | {
      readonly kind: "not_allowed";
      readonly email: string;
      /**
       * Present when a known account changed to a non-allowlisted address.
       * Its sessions are already deleted; the caller must also eject it from
       * open rooms via the revocation hook (design §6.3).
       */
      readonly revokedUserId?: string;
    }
  | { readonly kind: "email_conflict"; readonly email: string };

/**
 * Turns verified Google claims into a user row (design §6.1).
 *
 * Guarantees: a non-allowlisted email creates neither a user row nor a session;
 * an unverified email is treated as not allowlisted; a different `sub` cannot
 * take over an email that already belongs to another row. A known `sub` whose
 * Google email changed has the new address re-checked, and a non-allowlisted
 * new address revokes every existing session of that user.
 */
export function completeLogin(
  db: BunSQLiteDatabase<typeof schema>,
  config: ApiConfig,
  claims: GoogleIdentityClaims,
  now: number,
): LoginOutcome {
  if (!claims.emailVerified) {
    return { kind: "email_unverified" };
  }

  const email = normalizeEmail(claims.email);

  return db.transaction((tx): LoginOutcome => {
    const isAllowlistedInTx = (): boolean =>
      tx
        .select({ email: allowedEmails.email })
        .from(allowedEmails)
        .where(eq(allowedEmails.email, email))
        .limit(1)
        .get() !== undefined;

    const isAdmin = config.adminEmail !== null && email === config.adminEmail;
    const lastLoginAt = new Date(now);

    const bySub = tx
      .select()
      .from(users)
      .where(eq(users.googleSub, claims.sub))
      .limit(1)
      .get();

    if (bySub !== undefined) {
      if (bySub.email !== email) {
        const collision = tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.email, email), ne(users.id, bySub.id)))
          .limit(1)
          .get();
        if (collision !== undefined) {
          return { kind: "email_conflict", email };
        }

        const allowed = isAllowlistedInTx();
        tx.update(users)
          .set({
            email,
            name: claims.name,
            pictureUrl: claims.pictureUrl,
            isAdmin,
            ...(allowed ? { lastLoginAt } : {}),
          })
          .where(eq(users.id, bySub.id))
          .run();

        if (!allowed) {
          // "Change the Google email to become someone else" closes here: the
          // new address is not allowlisted, so the account loses every session.
          // The caller also ejects it from open rooms via the revocation hook.
          tx.delete(sessions).where(eq(sessions.userId, bySub.id)).run();
          return {
            kind: "not_allowed",
            email,
            revokedUserId: bySub.id,
          };
        }
      } else {
        if (!isAllowlistedInTx()) {
          return { kind: "not_allowed", email };
        }
        tx.update(users)
          .set({
            email,
            name: claims.name,
            pictureUrl: claims.pictureUrl,
            isAdmin,
            lastLoginAt,
          })
          .where(eq(users.id, bySub.id))
          .run();
      }

      const updated = tx
        .select()
        .from(users)
        .where(eq(users.id, bySub.id))
        .limit(1)
        .get();
      if (updated === undefined) {
        throw new Error("user vanished during login update");
      }
      return { kind: "ok", user: updated };
    }

    if (!isAllowlistedInTx()) {
      return { kind: "not_allowed", email };
    }

    const byEmail = tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1)
      .get();
    if (byEmail !== undefined) {
      // A different Google account already owns this address.
      return { kind: "email_conflict", email };
    }

    const created: UserRow = {
      id: uuidv7(now),
      googleSub: claims.sub,
      email,
      name: claims.name,
      pictureUrl: claims.pictureUrl,
      isAdmin,
      createdAt: new Date(now),
      lastLoginAt,
    };
    tx.insert(users).values(created).run();
    return { kind: "ok", user: created };
  });
}
