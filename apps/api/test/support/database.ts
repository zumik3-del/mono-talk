import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { openDatabase, type DatabaseHandle } from "../../src/db/client";

/** apps/api/drizzle, independent of the test process's working directory. */
const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "..", "drizzle");

export interface TempDatabase {
  readonly handle: DatabaseHandle;
  /** Closes the handle and removes the temporary directory. */
  cleanup(): void;
}

/**
 * Opens a fresh SQLite file in a temporary directory and applies every
 * migration, mirroring what the container entrypoint does before boot.
 */
export function createMigratedDatabase(): TempDatabase {
  const directory = mkdtempSync(join(tmpdir(), "mono-talk-test-"));
  const handle = openDatabase(join(directory, "mono-talk.db"));
  migrate(handle.db, { migrationsFolder: MIGRATIONS_FOLDER });

  return {
    handle,
    cleanup: () => {
      handle.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
