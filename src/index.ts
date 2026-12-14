import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { closeDatabase, openDatabase } from "./db/client.js";
import { migrateDatabase } from "./db/migrate.js";
import { ensureDemoSeeded } from "./services/demo.service.js";

function start(): void {
  const config = loadConfig(process.env);
  const client = openDatabase(config.databasePath);

  try {
    migrateDatabase(client);
    ensureDemoSeeded(client, config);
  } catch (error) {
    closeDatabase(client);
    throw error;
  }

  const app = createApp({ config, client });
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`Souk listening on http://localhost:${info.port}`);
  });

  const shutdown = (): void => {
    server.close(() => {
      closeDatabase(client);
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  start();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Souk failed to start: ${message}`);
  process.exitCode = 1;
}
