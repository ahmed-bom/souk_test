import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  type DbClient,
  openDatabase,
  withTransaction,
} from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import * as schema from "../../src/db/schema.js";

// M1-03 fixed contract (manager-defined):
// - openDatabase(path): creates parents for file paths, returns { sqlite, db, path }.
// - closeDatabase(client): releases the handle.
// - withTransaction(client, fn): commit on return, rollback on throw, return fn's value.
// - migrateDatabase(client): apply drizzle/0000_init.sql via the drizzle migrator, idempotent.
//
// Tests only use a real temporary SQLite file. No mocked database, no :memory: for WAL.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryDataDir = path.resolve(repoRoot, "data");

const requiredTables = [
  "app_settings",
  "audit_log",
  "categories",
  "disputes",
  "email_outbox",
  "email_tokens",
  "idempotency_keys",
  "kyc_submissions",
  "ledger_accounts",
  "ledger_entries",
  "ledger_transactions",
  "listing_images",
  "listings",
  "notifications",
  "offers",
  "orders",
  "reviews",
  "sessions",
  "users",
] as const;

let testDir: string;
const openClients = new Set<DbClient>();

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function databasePath(...segments: string[]): string {
  return path.join(testDir, ...segments);
}

function openTestDb(file: string): DbClient {
  const client = openDatabase(file);
  openClients.add(client);
  const resolved = path.resolve(client.path);
  expect(isInside(tmpdir(), resolved)).toBe(true);
  expect(isInside(repositoryDataDir, resolved)).toBe(false);
  expect(resolved).not.toBe(path.resolve(repositoryDataDir));
  return client;
}

function migrateAndOpen(...segments: string[]): DbClient {
  const client = openTestDb(databasePath(...segments));
  migrateDatabase(client);
  return client;
}

function dispose(client: DbClient): void {
  closeDatabase(client);
  openClients.delete(client);
}

function tableNames(client: DbClient): string[] {
  const rows = client.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function migrationCount(client: DbClient): number {
  const row = client.sqlite.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as {
    count: number;
  };
  return row.count;
}

function getSetting(client: DbClient, key: string): string | undefined {
  const row = client.sqlite.prepare("SELECT value_json FROM app_settings WHERE key = ?").get(key) as
    | { value_json: string }
    | undefined;
  return row?.value_json;
}

function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the callback to throw");
}

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), "souk-db-"));
});

afterEach(() => {
  for (const client of openClients) {
    closeDatabase(client);
  }
  openClients.clear();
  rmSync(testDir, { recursive: true, force: true });
  expect(existsSync(testDir)).toBe(false);
});

describe("openDatabase", () => {
  it("sets WAL, foreign keys, and a busy timeout on a temp-file database", () => {
    const file = databasePath("nested", "pragmas.db");
    const client = openTestDb(file);

    expect(existsSync(path.dirname(file))).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(client.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(client.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(client.sqlite.pragma("busy_timeout", { simple: true })).toBeGreaterThan(0);
  });

  it("uses a temporary database file outside the repository data directory", () => {
    const client = migrateAndOpen("guard", "souk.db");
    const resolved = path.resolve(client.path);

    expect(isInside(path.resolve(tmpdir()), resolved)).toBe(true);
    expect(isInside(repositoryDataDir, resolved)).toBe(false);
  });
});

describe("migrateDatabase", () => {
  it("creates every M1 table and the drizzle migrations table", () => {
    const client = migrateAndOpen("migrate", "fresh.db");
    const names = tableNames(client);

    for (const table of requiredTables) {
      expect(names).toContain(table);
    }
    expect(names).toContain("__drizzle_migrations");
    expect(requiredTables).toHaveLength(19);
  });

  it("is idempotent and keeps existing data on a second run", () => {
    const client = migrateAndOpen("migrate", "twice.db");
    const before = migrationCount(client);

    client.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("keep-me", '{"value":42}');

    migrateDatabase(client);

    expect(migrationCount(client)).toBe(before);
    expect(before).toBeGreaterThan(0);
    expect(getSetting(client, "keep-me")).toBe('{"value":42}');
    expect(tableNames(client)).toContain("users");
  });

  it("enforces foreign keys after migration", () => {
    const client = migrateAndOpen("migrate", "foreign-keys.db");
    const insertSession = client.sqlite.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at) VALUES (?, ?, ?, ?, ?)",
    );

    const failure = captureThrow(() =>
      insertSession.run("session-orphan", "missing-user", "hash-orphan", "csrf-orphan", 1),
    );
    expect(failure).toMatchObject({ code: "SQLITE_CONSTRAINT_FOREIGNKEY" });

    client.sqlite
      .prepare("INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)")
      .run("user-1", "user-1@example.com", "password-hash", "Utilisateur");

    insertSession.run("session-1", "user-1", "hash-1", "csrf-1", 1);

    const row = client.sqlite.prepare("SELECT COUNT(*) AS count FROM sessions").get() as {
      count: number;
    };
    expect(row.count).toBe(1);
  });
});

describe("withTransaction", () => {
  it("commits on success and returns the callback value", () => {
    const client = migrateAndOpen("tx", "commit.db");

    const result = withTransaction(client, (db) => {
      db.insert(schema.appSettings).values({ key: "tx-commit", valueJson: '{"ok":true}' }).run();
      return "committed";
    });

    expect(result).toBe("committed");
    expect(getSetting(client, "tx-commit")).toBe('{"ok":true}');
  });

  it("rolls back inserts and updates and propagates the thrown error", () => {
    const client = migrateAndOpen("tx", "rollback.db");

    client.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("tx-existing", '"before"');

    const schemaBefore = tableNames(client);
    const boom = new Error("transaction boom");

    const captured = captureThrow(() =>
      withTransaction(client, (db) => {
        db.insert(schema.appSettings).values({ key: "tx-rollback", valueJson: '"new"' }).run();
        db.update(schema.appSettings)
          .set({ valueJson: '"after"' })
          .where(eq(schema.appSettings.key, "tx-existing"))
          .run();
        throw boom;
      }),
    );

    expect(captured).toBe(boom);
    expect(getSetting(client, "tx-rollback")).toBeUndefined();
    expect(getSetting(client, "tx-existing")).toBe('"before"');
    expect(tableNames(client)).toEqual(schemaBefore);
  });
});

describe("temporary database isolation", () => {
  it("keeps two databases created in parallel fully separate", async () => {
    const create = async (...segments: string[]): Promise<DbClient> => migrateAndOpen(...segments);

    const [first, second] = await Promise.all([
      create("first", "souk.db"),
      create("second", "souk.db"),
    ]);
    expect(path.resolve(first.path)).not.toBe(path.resolve(second.path));

    first.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("only-first", '"first"');
    second.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("only-second", '"second"');

    expect(getSetting(first, "only-first")).toBe('"first"');
    expect(getSetting(first, "only-second")).toBeUndefined();
    expect(getSetting(second, "only-second")).toBe('"second"');
    expect(getSetting(second, "only-first")).toBeUndefined();
  });
});

describe("closeDatabase", () => {
  it("releases the handle and the temp directory cleanup removes WAL side files", () => {
    const client = migrateAndOpen("close", "lifecycle.db");
    const file = path.resolve(client.path);

    client.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("closed", '"yes"');

    expect(existsSync(file)).toBe(true);

    dispose(client);

    expect(client.sqlite.open).toBe(false);
    expect(() => client.sqlite.prepare("SELECT 1")).toThrow();

    rmSync(testDir, { recursive: true, force: true });

    expect(existsSync(testDir)).toBe(false);
    for (const suffix of ["", "-wal", "-shm"]) {
      expect(existsSync(`${file}${suffix}`)).toBe(false);
    }
  });
});
