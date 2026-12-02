import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";
import { closeDatabase, openDatabase } from "./client.js";
import { migrateDatabase } from "./migrate.js";
import { seedDatabase } from "./seed.js";

const DATABASE_FILES = ["", "-wal", "-shm"] as const;

export function resetDatabase(databasePath: string): void {
  for (const suffix of DATABASE_FILES) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }

  const client = openDatabase(databasePath);
  try {
    migrateDatabase(client);
    seedDatabase(client);
  } finally {
    closeDatabase(client);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(entry).href === import.meta.url;
}

if (isMainModule()) {
  // The reset CLI only needs the database location. Restricting the env avoids
  // unrelated app settings (for example a test runner's BASE_URL) blocking it.
  const config = loadConfig({ DATABASE_PATH: process.env.DATABASE_PATH });
  resetDatabase(config.databasePath);
  console.log(`Database reset and seeded at ${config.databasePath}`);
}
