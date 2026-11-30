import { eq, type InferSelectModel } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_COOKIE_NAME,
  SESSION_RENEW_INTERVAL_MS,
  SESSION_SLIDING_TTL_MS,
} from "@mono-talk/shared";
import type { ApiConfig } from "../config";
import { sessions, users } from "../db/schema";
import type * as schema from "../db/schema";
import { isAllowlisted, normalizeEmail } from "./allowlist";
import type { Clock } from "./clock";
import { serializeCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";

export type UserRow = InferSelectModel<typeof users>;
export type SessionRow = InferSelectModel<typeof sessions>;

export interface AuthenticatedRequest {
  readonly user: UserRow;
  readonly session: SessionRow;
}

/**
 * Outcome of validating a session cookie. Split rather than throwing so the
 * route layer decides which cookie to clear and which error code to raise
 * (design §6.2 steps 3-4).
 */
export type AuthenticationResult =
  | {
      readonly kind: "ok";
      readonly user: UserRow;
      readonly session: SessionRow;
      /** Set only when the sliding TTL was renewed on this request. */
      readonly renewalCookie: string | null;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "not_allowed" };

/** Session store and per-request authentication (design §6.2-6.3). */
export class SessionService {
  constructor(
    private readonly db: BunSQLiteDatabase<typeof schema>,
    private readonly config: ApiConfig,
    private readonly clock: Clock,
  ) {}

  /** Creates a session row and returns the plaintext token for the cookie. */
  create(
    userId: string,
    userAgent: string | null,
    ipHash: string | null,
  ): { token: string; session: SessionRow } {
    const now = this.clock.now();
    const token = randomToken(32);
    const session: SessionRow = {
      id: sha256Hex(token),
      userId,
      createdAt: new Date(now),
      lastSeenAt: new Date(now),
      expiresAt: new Date(now + SESSION_SLIDING_TTL_MS),
      absoluteExpiresAt: new Date(now + SESSION_ABSOLUTE_TTL_MS),
      revokedAt: null,
      userAgent,
      ipHash,
    };

    this.db.insert(sessions).values(session).run();
    return { token, session };
  }

  /** Builds the `Set-Cookie` value for a session token. */
  cookie(token: string, session: SessionRow): string {
    const now = this.clock.now();
    const expiresAt = Math.min(
      session.expiresAt.getTime(),
      session.absoluteExpiresAt.getTime(),
    );
    return serializeCookie(SESSION_COOKIE_NAME, token, {
      path: "/",
      maxAgeSeconds: Math.floor((expiresAt - now) / 1_000),
    });
  }

  /**
   * Validates a cookie token (design §6.2).
   *
   * Order matters: revoked/expired rows are deleted, then the allowlist is
   * checked, then the sliding TTL is renewed at most once per interval.
   */
  authenticate(token: string | null): AuthenticationResult {
    if (token === null || token.length === 0) {
      return { kind: "missing" };
    }

    const id = sha256Hex(token);
    const row = this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, id))
      .limit(1)
      .get();

    if (row === undefined) {
      return { kind: "invalid" };
    }

    const { session, user } = row;
    const now = this.clock.now();

    if (
      session.revokedAt !== null ||
      now > session.expiresAt.getTime() ||
      now > session.absoluteExpiresAt.getTime()
    ) {
      this.deleteById(id);
      return { kind: "invalid" };
    }

    // Invariant I1: the allowlist is re-read on every authenticated request.
    if (!isAllowlisted(this.db, user.email)) {
      this.deleteById(id);
      return { kind: "not_allowed" };
    }

    let renewalCookie: string | null = null;
    if (now - session.lastSeenAt.getTime() > SESSION_RENEW_INTERVAL_MS) {
      const nextExpiry = Math.min(
        now + SESSION_SLIDING_TTL_MS,
        session.absoluteExpiresAt.getTime(),
      );
      const lastSeenAt = new Date(now);
      const expiresAt = new Date(nextExpiry);
      this.db
        .update(sessions)
        .set({ lastSeenAt, expiresAt })
        .where(eq(sessions.id, id))
        .run();
      session.lastSeenAt = lastSeenAt;
      session.expiresAt = expiresAt;
      renewalCookie = this.cookie(token, session);
    }

    return { kind: "ok", user, session, renewalCookie };
  }

  /** Deletes one session row (logout). */
  deleteById(id: string): void {
    this.db.delete(sessions).where(eq(sessions.id, id)).run();
  }

  /** Deletes every session of a user and returns the number of rows removed. */
  revokeAll(userId: string): number {
    return this.db
      .delete(sessions)
      .where(eq(sessions.userId, userId))
      .returning({ id: sessions.id })
      .all().length;
  }

  /** Hash of an IP address for storage/logs (design §11.4). */
  hashIp(ip: string): string {
    return sha256Hex(`${ip}${this.config.sessionIpSalt}`);
  }

  /** Hash of an email address for denial logs (design §11.4). */
  hashEmail(email: string): string {
    return sha256Hex(`${normalizeEmail(email)}${this.config.sessionIpSalt}`);
  }
}
