import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit configuration for the SQLite database.
 *
 * `bun run db:generate` writes migrations to ./drizzle; the API applies them
 * with `bun run migrate` at deploy time. drizzle-kit is a dev dependency and
 * is not installed in the runtime image.
 */
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env["DATABASE_PATH"] ?? "./data/mono-talk.db",
  },
});
