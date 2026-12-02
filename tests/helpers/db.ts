import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export const REPOSITORY_DATA_DIR = path.resolve(repoRoot, "data");

const DATABASE_SUFFIXES = ["", "-wal", "-shm"] as const;

export type TestDb = {
  client: DbClient;
  dbPath: string;
  dir: string;
  cleanup(): void;
};

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Refuse any path that resolves inside the repository `data/` directory.
 * The test suite must never open, create, or remove the developer database.
 */
export function assertOutsideRepositoryData(target: string): void {
  const resolved = path.resolve(target);
  if (isInside(REPOSITORY_DATA_DIR, resolved)) {
    throw new Error(`Refusing to use the repository data directory: ${resolved}`);
  }
}

/**
 * Create an isolated file-backed SQLite database with all migrations applied.
 * The directory is unique under `os.tmpdir()` and never inside the repository.
 */
export function createTestDb(): TestDb {
  const dir = mkdtempSync(path.join(tmpdir(), "souk-test-"));
  assertOutsideRepositoryData(dir);

  const dbPath = path.join(dir, "souk.db");
  assertOutsideRepositoryData(dbPath);

  let cleaned = false;
  const client = openDatabase(dbPath);

  try {
    migrateDatabase(client);
  } catch (error) {
    closeDatabase(client);
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    client,
    dbPath,
    dir,
    cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      closeDatabase(client);
      for (const suffix of DATABASE_SUFFIXES) {
        rmSync(`${dbPath}${suffix}`, { force: true });
      }
      rmSync(dir, { recursive: true, force: true });
      if (existsSync(dir)) {
        throw new Error(`Failed to remove test database directory: ${dir}`);
      }
    },
  };
}

/**
 * Run a callback against a fresh test database and always clean it up.
 */
export async function withTestDb<T>(fn: (context: TestDb) => T | Promise<T>): Promise<T> {
  const context = createTestDb();
  try {
    return await fn(context);
  } finally {
    context.cleanup();
  }
}
