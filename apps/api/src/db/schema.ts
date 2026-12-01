import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Drizzle schema for the SQLite database (design §3-4).
 *
 * Conventions:
 * - every timestamp is stored as epoch milliseconds (`mode: "timestamp_ms"`);
 * - ids are UUIDv7 text, assigned by the caller;
 * - every enum is a `CHECK` constraint, never a free string;
 * - presence is LiveKit's, so there is no presence table here.
 *
 * This file is a serialized surface: feature tasks depend on it instead of
 * editing it. Run `bun run db:generate` after a deliberate change.
 */

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    googleSub: text("google_sub").notNull(),
    /** Always lowercased; see the users_email_uq index. */
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    pictureUrl: text("picture_url"),
    isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("users_google_sub_uq").on(t.googleSub),
    uniqueIndex("users_email_uq").on(t.email),
  ],
);

export const allowedEmails = sqliteTable(
  "allowed_emails",
  {
    /** Always lowercased. The single access authority (invariant I1). */
    email: text("email").primaryKey(),
    addedByUserId: text("added_by_user_id").references(() => users.id),
    source: text("source").notNull().default("admin"),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check("allowed_emails_source_ck", sql`${t.source} in ('bootstrap','admin')`),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the opaque cookie token, hex encoded; never the token (I4). */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    /** Sliding expiry (30 days from the last renewal). */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Hard cap (90 days from creation) that sliding renewal cannot exceed. */
    absoluteExpiresAt: integer("absolute_expires_at", {
      mode: "timestamp_ms",
    }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    userAgent: text("user_agent"),
    /** sha256(ip + SESSION_IP_SALT), never the raw address. */
    ipHash: text("ip_hash"),
  },
  (t) => [
    index("sessions_user_id_ix").on(t.userId),
    index("sessions_expires_at_ix").on(t.expiresAt),
  ],
);

export const oauthStates = sqliteTable(
  "oauth_states",
  {
    state: text("state").primaryKey(),
    codeVerifier: text("code_verifier").notNull(),
    returnTo: text("return_to"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("oauth_states_expires_at_ix").on(t.expiresAt)],
);

export const rooms = sqliteTable(
  "rooms",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("event"),
    ownerUserId: text("owner_user_id").references(() => users.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    emptyAt: integer("empty_at", { mode: "timestamp_ms" }),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("rooms_closed_at_ix").on(t.closedAt),
    check("rooms_kind_ck", sql`${t.kind} in ('main','event')`),
    uniqueIndex("rooms_main_uq")
      .on(t.kind)
      .where(sql.raw("\"kind\" = 'main'")),
  ],
);

export const roomMembers = sqliteTable(
  "room_members",
  {
    roomId: text("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
    removedByUserId: text("removed_by_user_id").references(() => users.id),
  },
  (t) => [
    primaryKey({ columns: [t.roomId, t.userId] }),
    index("room_members_user_ix").on(t.userId),
    check("room_members_role_ck", sql`${t.role} in ('owner','member')`),
  ],
);

export const auditEntries = sqliteTable(
  "audit_entries",
  {
    id: text("id").primaryKey(),
    actorUserId: text("actor_user_id").references(() => users.id),
    /** allowlist.add | allowlist.remove | user.revoke | member.kick | room.delete */
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    meta: text("meta", { mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("audit_entries_created_ix").on(t.createdAt)],
);

/**
 * LiveKit webhook deduplication (design §4.3). LiveKit retries deliveries, so
 * the event id is the primary key: a duplicate is a no-op instead of a second
 * audit row or cache update.
 */
export const webhookEvents = sqliteTable("webhook_events", {
  eventId: text("event_id").primaryKey(),
  receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
});
