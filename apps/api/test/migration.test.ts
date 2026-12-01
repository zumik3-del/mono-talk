import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { openDatabase } from "../src/db/client";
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

const API_ROOT = join(import.meta.dir, "..");
const MIGRATIONS_FOLDER = join(API_ROOT, "drizzle");
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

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

interface ColumnInfo {
  readonly name: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
}

function columns(sqlite: Database, table: string): Map<string, ColumnInfo> {
  const rows = sqlite
    .query(`pragma table_info('${table}')`)
    .all() as ColumnInfo[];
  return new Map(rows.map((row) => [row.name, row]));
}

interface JournalEntry {
  readonly idx: number;
  readonly version: string;
  readonly when: number;
  readonly tag: string;
  readonly breakpoints: boolean;
}

interface Journal {
  readonly version: string;
  readonly dialect: string;
  readonly entries: JournalEntry[];
}

function writePreLifecycleMigrations(folder: string): void {
  mkdirSync(join(folder, "meta"), { recursive: true });
  for (const tag of ["0000_baseline", "0001_previous_thundra"] as const) {
    cpSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(folder, `${tag}.sql`));
  }
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  ) as Journal;
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({
      version: journal.version,
      dialect: journal.dialect,
      entries: journal.entries.filter((entry) => entry.idx <= 1),
    }),
  );
}

interface SeededRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly owner_user_id: string | null;
  readonly created_at: number;
  readonly empty_at: number | null;
  readonly closed_at: number | null;
}

interface SeededMember {
  readonly room_id: string;
  readonly user_id: string;
  readonly role: string;
  readonly last_seen_at: number | null;
  readonly removed_at: number | null;
}

function readRooms(sqlite: Database): SeededRow[] {
  return sqlite
    .query(
      `select id, name, kind, owner_user_id, created_at, empty_at, closed_at
       from rooms order by id`,
    )
    .all() as SeededRow[];
}

function readMembers(sqlite: Database): SeededMember[] {
  return sqlite
    .query(
      `select room_id, user_id, role, last_seen_at, removed_at
       from room_members order by room_id, user_id`,
    )
    .all() as SeededMember[];
}

function seedPopulatedDatabase(sqlite: Database): void {
  const insertUser = sqlite.query(
    `insert into users (id, google_sub, email, name, created_at)
     values (?, ?, ?, '', ?)`,
  );
  insertUser.run("u1", "sub-u1", "owner@example.com", NOW - 30 * DAY_MS);
  insertUser.run("u2", "sub-u2", "rider@example.com", NOW - 30 * DAY_MS);

  const insertRoom = sqlite.query(
    `insert into rooms (id, name, owner_user_id, created_at, updated_at, closed_at)
     values (?, ?, ?, ?, ?, ?)`,
  );
  insertRoom.run(
    "room-abandoned",
    "Abandoned",
    "u1",
    NOW - 10 * DAY_MS,
    NOW - 10 * DAY_MS,
    null,
  );
  insertRoom.run(
    "room-active",
    "Active",
    "u1",
    NOW - 10 * DAY_MS,
    NOW - 10 * DAY_MS,
    null,
  );
  insertRoom.run(
    "room-unused",
    "Unused",
    "u1",
    NOW - 3 * DAY_MS,
    NOW - 3 * DAY_MS,
    null,
  );
  insertRoom.run(
    "room-closed",
    "Closed",
    "u1",
    NOW - 20 * DAY_MS,
    NOW - 2 * DAY_MS,
    NOW - 2 * DAY_MS,
  );

  const insertMember = sqlite.query(
    `insert into room_members
       (room_id, user_id, role, joined_at, last_seen_at, removed_at, removed_by_user_id)
     values (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertMember.run(
    "room-abandoned",
    "u1",
    "owner",
    NOW - 3 * DAY_MS - 60 * MINUTE_MS,
    NOW - 3 * DAY_MS,
    null,
    null,
  );
  insertMember.run(
    "room-abandoned",
    "u2",
    "member",
    NOW - 3 * DAY_MS - 60 * MINUTE_MS,
    NOW - 10 * DAY_MS,
    NOW - 9 * DAY_MS,
    "u1",
  );
  insertMember.run(
    "room-active",
    "u1",
    "owner",
    NOW - 6 * MINUTE_MS,
    NOW - 5 * MINUTE_MS,
    null,
    null,
  );
  insertMember.run(
    "room-closed",
    "u1",
    "owner",
    NOW - 20 * DAY_MS,
    NOW - 3 * DAY_MS,
    null,
    null,
  );
}

function runProductionMigrate(databasePath: string): {
  readonly code: number;
  readonly output: string;
} {
  const result = Bun.spawnSync({
    cmd: ["bun", "src/db/migrate.ts"],
    cwd: API_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      DATABASE_PATH: databasePath,
      NODE_ENV: "test",
      NO_COLOR: "1",
    },
  });
  return {
    code: result.exitCode ?? -1,
    output: `${result.stdout.toString()}\n${result.stderr.toString()}`,
  };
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
        "rooms_main_uq",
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

  test("the room lifecycle migration adds kind, empty_at and a partial main-room index", () => {
    const { handle, cleanup } = createMigratedDatabase();
    try {
      const roomColumns = columns(handle.sqlite, "rooms");
      expect(roomColumns.get("kind")?.notnull).toBe(1);
      expect(roomColumns.get("kind")?.dflt_value).toBe("'event'");
      expect(roomColumns.get("empty_at")?.notnull).toBe(0);
      expect(roomColumns.get("owner_user_id")?.notnull).toBe(0);

      const index = handle.sqlite
        .query(
          `select sql from sqlite_master
           where type = 'index' and name = 'rooms_main_uq'`,
        )
        .get() as { readonly sql: string } | null;
      expect(index).not.toBeNull();
      expect(index?.sql ?? "").toMatch(/WHERE/i);
      expect(index?.sql ?? "").toContain("'main'");
    } finally {
      cleanup();
    }
  });

  test("applying the room lifecycle migration to a populated database keeps every room and roster row and backfills empty_at", () => {
    const directory = mkdtempSync(join(tmpdir(), "mono-talk-migration-"));
    const databasePath = join(directory, "mono-talk.db");
    const preFolder = join(directory, "drizzle-0001");
    let expectedMembers: SeededMember[] = [];
    try {
      writePreLifecycleMigrations(preFolder);
      const pre = openDatabase(databasePath);
      try {
        migrate(pre.db, { migrationsFolder: preFolder });
        seedPopulatedDatabase(pre.sqlite);
        expectedMembers = readMembers(pre.sqlite);
        expect(expectedMembers).toHaveLength(4);
      } finally {
        pre.close();
      }

      const first = runProductionMigrate(databasePath);
      expect(first.code).toBe(0);

      const migrated = openDatabase(databasePath);
      try {
        const rooms = readRooms(migrated.sqlite);
        expect(rooms.map((room) => room.id)).toEqual([
          "room-abandoned",
          "room-active",
          "room-closed",
          "room-unused",
        ]);
        expect(rooms.map((room) => room.name)).toEqual([
          "Abandoned",
          "Active",
          "Closed",
          "Unused",
        ]);
        expect(rooms.map((room) => room.kind)).toEqual([
          "event",
          "event",
          "event",
          "event",
        ]);
        expect(rooms.map((room) => room.owner_user_id)).toEqual([
          "u1",
          "u1",
          "u1",
          "u1",
        ]);

        const byId = new Map(rooms.map((room) => [room.id, room]));
        expect(byId.get("room-abandoned")?.empty_at).toBe(NOW - 3 * DAY_MS);
        expect(byId.get("room-active")?.empty_at).toBe(
          NOW - 5 * MINUTE_MS,
        );
        expect(byId.get("room-unused")?.empty_at).toBeNull();
        expect(byId.get("room-closed")?.empty_at).toBeNull();

        expect(byId.get("room-abandoned")?.closed_at).toBeNull();
        expect(byId.get("room-active")?.closed_at).toBeNull();
        expect(byId.get("room-unused")?.closed_at).toBeNull();
        expect(byId.get("room-closed")?.closed_at).toBe(NOW - 2 * DAY_MS);

        expect(readMembers(migrated.sqlite)).toEqual(expectedMembers);
        expect(
          migrated.sqlite.query("PRAGMA foreign_key_check").all(),
        ).toEqual([]);
      } finally {
        migrated.close();
      }

      const second = runProductionMigrate(databasePath);
      expect(second.code).toBe(0);

      const reapplied = openDatabase(databasePath);
      try {
        expect(readRooms(reapplied.sqlite)).toEqual([
          {
            id: "room-abandoned",
            name: "Abandoned",
            kind: "event",
            owner_user_id: "u1",
            created_at: NOW - 10 * DAY_MS,
            empty_at: NOW - 3 * DAY_MS,
            closed_at: null,
          },
          {
            id: "room-active",
            name: "Active",
            kind: "event",
            owner_user_id: "u1",
            created_at: NOW - 10 * DAY_MS,
            empty_at: NOW - 5 * MINUTE_MS,
            closed_at: null,
          },
          {
            id: "room-closed",
            name: "Closed",
            kind: "event",
            owner_user_id: "u1",
            created_at: NOW - 20 * DAY_MS,
            empty_at: null,
            closed_at: NOW - 2 * DAY_MS,
          },
          {
            id: "room-unused",
            name: "Unused",
            kind: "event",
            owner_user_id: "u1",
            created_at: NOW - 3 * DAY_MS,
            empty_at: null,
            closed_at: null,
          },
        ]);
        expect(readMembers(reapplied.sqlite)).toEqual(expectedMembers);
      } finally {
        reapplied.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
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
