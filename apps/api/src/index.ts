import { createApp } from "./app";
import { ConfigError, loadConfig } from "./config";
import type { ApiConfig } from "./config";
import { ensureAdminBootstrap } from "./db/bootstrap";
import { openDatabase } from "./db/client";
import { startRetentionSweeps } from "./db/retention";
import { createLogger } from "./logging";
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

  const app = createApp({
    version: APP_VERSION,
    uptime: () => process.uptime(),
    database,
    config,
    logger,
  });

  app.listen({ hostname: config.host, port: config.port });
  // Retention sweeps belong to the process entrypoint, never to createApp:
  // tests build the app and must not schedule background deletes.
  const retention = startRetentionSweeps(database.db, { logger });
  console.log(
    `[api] v${APP_VERSION} listening on http://${config.host}:${config.port}`,
  );

  const shutdown = (signal: NodeJS.Signals): void => {
    console.log(`[api] ${signal} received, shutting down`);
    retention.stop();
    void app.stop().then(() => {
      database.close();
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main();
