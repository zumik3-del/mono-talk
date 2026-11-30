import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema";

export interface DatabaseHandle {
  readonly sqlite: Database;
  readonly db: BunSQLiteDatabase<typeof schema>;
  close(): void;
}

/**
 * Opens the SQLite file and returns a Drizzle client bound to it.
 *
 * WAL keeps a single-writer/readers workload cheap on a small VPS and
 * `busy_timeout` avoids spurious SQLITE_BUSY under concurrent requests.
 */
export function openDatabase(databasePath: string): DatabaseHandle {
  const absolutePath = resolve(databasePath);
  mkdirSync(dirname(absolutePath), { recursive: true });

  const sqlite = new Database(absolutePath, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  return {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close: () => sqlite.close(),
  };
}
