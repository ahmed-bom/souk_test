import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { loadConfig } from "../config.js";
import { closeDatabase, type DbClient, openDatabase } from "./client.js";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export function migrateDatabase(client: DbClient): void {
  migrate(client.db, { migrationsFolder });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(entry).href === import.meta.url;
}

if (isMainModule()) {
  const config = loadConfig(process.env);
  const client = openDatabase(config.databasePath);
  try {
    migrateDatabase(client);
    console.log(`Migrations applied to ${config.databasePath}`);
  } finally {
    closeDatabase(client);
  }
}
