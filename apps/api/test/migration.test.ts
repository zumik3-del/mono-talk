import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { join } from "node:path";
import { createMigratedDatabase } from "./support/database";

const EXPECTED_TABLES = [
  "allowed_emails",
  "audit_entries",
  "oauth_states",
  "room_members",
  "rooms",
  "sessions",
  "users",
  "webhook_events",
] as const;

function tableNames(sqlite: Database): string[] {
  return (
    sqlite
      .query(
        `select name from sqlite_master
         where type = 'table'
           and name not like 'sqlite_%'
           and name <> '__drizzle_migrations'
         order by name`,
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function indexNames(sqlite: Database): string[] {
  return (
    sqlite
      .query(`select name from sqlite_master where type = 'index' order by name`)
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

describe("drizzle migrations", () => {
  test("apply to an empty database and create every v0.1 table", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      expect(tableNames(handle.sqlite)).toEqual([...EXPECTED_TABLES]);

      const indexes = indexNames(handle.sqlite);
      for (const name of [
        "users_google_sub_uq",
        "users_email_uq",
        "sessions_user_id_ix",
        "sessions_expires_at_ix",
        "oauth_states_expires_at_ix",
        "rooms_closed_at_ix",
        "room_members_user_ix",
        "audit_entries_created_ix",
      ]) {
        expect(indexes).toContain(name);
      }

      expect(handle.sqlite.query("PRAGMA foreign_key_check").all()).toEqual(
        [],
      );
    } finally {
      cleanup();
    }
  });

  test("re-applying the migration chain is a no-op", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      migrate(handle.db, {
        migrationsFolder: join(import.meta.dir, "..", "drizzle"),
      });

      expect(tableNames(handle.sqlite)).toEqual([...EXPECTED_TABLES]);
    } finally {
      cleanup();
    }
  });

  test("enforce enum checks and foreign keys", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      const now = Date.now();

      expect(() =>
        handle.sqlite.exec(
          `insert into allowed_emails (email, source, created_at)
           values ('rider@example.com', 'root', ${now})`,
        ),
      ).toThrow();

      expect(() =>
        handle.sqlite.exec(
          `insert into room_members (room_id, user_id, role, joined_at)
           values ('missing-room', 'missing-user', 'member', ${now})`,
        ),
      ).toThrow();

      handle.sqlite.exec(
        `insert into users (id, google_sub, email, created_at)
         values ('u1', 'sub-1', 'rider@example.com', ${now})`,
      );
      expect(() =>
        handle.sqlite.exec(
          `insert into users (id, google_sub, email, created_at)
           values ('u2', 'sub-2', 'rider@example.com', ${now})`,
        ),
      ).toThrow();
      expect(() =>
        handle.sqlite.exec(
          `insert into users (id, google_sub, email, created_at)
           values ('u3', 'sub-1', 'other@example.com', ${now})`,
        ),
      ).toThrow();
    } finally {
      cleanup();
    }
  });
});
