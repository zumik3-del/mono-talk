-- Baseline migration: the schema is intentionally empty in the skeleton.
--
-- Feature tasks add tables to apps/api/src/db/schema.ts and ship their own
-- generated migration (`bun run db:generate`). This file exists so
-- `bun run migrate` is a working, ordered migration chain from day one.
--
-- A single PRAGMA is required because the Drizzle migrator refuses a purely
-- comment-only file; it records the baseline schema version and stores no data.
PRAGMA user_version = 1;
