import { ROOM_IDLE_SWEEP_INTERVAL_MS } from "@mono-talk/shared";
import { createApp, resolveLiveKitService } from "./app";
import { ConfigError, loadConfig } from "./config";
import type { ApiConfig } from "./config";
import { ensureAdminBootstrap } from "./db/bootstrap";
import { openDatabase } from "./db/client";
import { ensureMainRoom, type MainRoomSeedResult } from "./db/main-room";
import { startRetentionSweeps } from "./db/retention";
import { createLogger } from "./logging";
import { LIVEKIT_WEBHOOK_PATH } from "./rooms";
import { closeIdleRooms } from "./rooms/closer";
import { APP_VERSION } from "./version";

function readConfigOrExit(): ApiConfig {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[api] invalid configuration: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

function main(): void {
  const config = readConfigOrExit();
  const database = openDatabase(config.databasePath);
  const logger = createLogger(config.logLevel);

  if (config.adminEmail === null) {
    console.warn("[api] ADMIN_EMAIL is not set; skipping admin bootstrap");
  } else {
    const bootstrap = ensureAdminBootstrap(database.db, config.adminEmail);
    console.log(
      `[api] admin bootstrap: allowlist row ${
        bootstrap.allowlistInserted ? "inserted" : "present"
      }, ${bootstrap.usersChecked} user row(s) checked`,
    );
  }

  let mainRoom: MainRoomSeedResult;
  try {
    mainRoom = ensureMainRoom(database.db);
  } catch (error) {
    console.error(
      `[api] cannot seed the main room; run \`bun run migrate\`: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    database.close();
    process.exit(1);
  }
  console.log(
    `[api] main room ${mainRoom.roomId} ${
      mainRoom.seeded ? "seeded" : "present"
    }`,
  );

  let app: ReturnType<typeof createApp>;
  const livekit = resolveLiveKitService(config);
  try {
    // The production guard lives in createApp: it refuses to start without
    // real LiveKit credentials or with the auth no-op revocation hook.
    app = createApp({
      version: APP_VERSION,
      uptime: () => process.uptime(),
      database,
      config,
      logger,
      production: process.env.NODE_ENV === "production",
      // The LiveKit callback is server-to-server and has no browser Origin;
      // the rooms plugin verifies the LiveKit signature itself (design §6.4).
      csrfExemptPaths: [LIVEKIT_WEBHOOK_PATH],
      rooms: { livekit },
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[api] refusing to start: ${error.message}`);
      database.close();
      process.exit(1);
    }
    throw error;
  }

  app.listen({ hostname: config.host, port: config.port });
  // Retention sweeps belong to the process entrypoint, never to createApp:
  // tests build the app and must not schedule background deletes.
  const retention = startRetentionSweeps(database.db, {
    logger,
    asyncJobs: [
      {
        name: "rooms.idle",
        intervalMs: ROOM_IDLE_SWEEP_INTERVAL_MS,
        run: async (now) =>
          (
            await closeIdleRooms({
              db: database.db,
              livekit,
              now,
              logger,
            })
          ).closed,
      },
    ],
  });
  console.log(
    `[api] v${APP_VERSION} listening on http://${config.host}:${config.port}`,
  );

  const shutdown = (signal: NodeJS.Signals): void => {
    console.log(`[api] ${signal} received, shutting down`);
    retention.stop();
    void app.stop().then(() => {
      try {
        database.close();
      } catch (error) {
        console.error(
          `[api] database close failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main();
