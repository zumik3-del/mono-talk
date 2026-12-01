import { resolve } from "node:path";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { loadConfig } from "../config";
import { openDatabase } from "./client";

/**
 * Applies pending SQL migrations from ./drizzle.
 *
 * Run from the apps/api package root: `bun run migrate` (repo root) or the
 * Docker image, whose WORKDIR /app contains ./drizzle.
 */
const config = loadConfig(process.env);
const migrationsFolder = resolve(process.cwd(), "drizzle");

const handle = openDatabase(config.databasePath);

try {
  handle.sqlite.exec("PRAGMA foreign_keys = OFF;");
  migrate(handle.db, { migrationsFolder });
  console.log(`[migrate] applied migrations from ${migrationsFolder}`);
} finally {
  handle.close();
}
