import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type SoukDb = BetterSQLite3Database<typeof schema>;

export type DbClient = {
  sqlite: Database.Database;
  db: SoukDb;
  path: string;
};

const MEMORY_PATH = ":memory:";

export function openDatabase(databasePath: string): DbClient {
  if (databasePath !== MEMORY_PATH) {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const sqlite = new Database(databasePath);
  if (databasePath !== MEMORY_PATH) {
    sqlite.pragma("journal_mode = WAL");
  }
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  return { sqlite, db: drizzle(sqlite, { schema }), path: databasePath };
}

export function closeDatabase(client: DbClient): void {
  if (client.sqlite.open) {
    client.sqlite.close();
  }
}

export function withTransaction<T>(client: DbClient, fn: (db: SoukDb) => T): T {
  return client.sqlite.transaction(() => fn(client.db))();
}
