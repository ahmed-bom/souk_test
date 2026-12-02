import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { resetDatabase } from "../../src/db/reset.js";
import { seedDatabase } from "../../src/db/seed.js";

// M1-04 fixed contract (manager-defined):
// - seedDatabase(client): deterministic, idempotent, seeds exactly the eight fixed categories.
// - resetDatabase(path): deletes the db and -wal/-shm siblings, recreates, migrates, seeds, closes.
// - Both CLIs are import-safe and run from loadConfig(process.env) when executed directly.
//
// Tests use real temporary SQLite files only. No mocked database, no repository data/ access.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryDataDir = path.resolve(repoRoot, "data");
const tsxBinary = path.join(repoRoot, "node_modules", ".bin", "tsx");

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

const expectedTables = [...requiredTables, "__drizzle_migrations"].sort();

type CategoryRow = {
  id: string;
  slug: string;
  nameFr: string;
  sortOrder: number;
};

const expectedCategories: CategoryRow[] = [
  { id: "cat_electronique", slug: "electronique", nameFr: "Électronique", sortOrder: 10 },
  { id: "cat_mode", slug: "mode", nameFr: "Mode", sortOrder: 20 },
  { id: "cat_maison", slug: "maison", nameFr: "Maison", sortOrder: 30 },
  { id: "cat_sport", slug: "sport", nameFr: "Sport", sortOrder: 40 },
  { id: "cat_beaute", slug: "beaute", nameFr: "Beauté", sortOrder: 50 },
  { id: "cat_collection", slug: "collection", nameFr: "Collection", sortOrder: 60 },
  { id: "cat_auto", slug: "auto", nameFr: "Auto", sortOrder: 70 },
  { id: "cat_autres", slug: "autres", nameFr: "Autres", sortOrder: 80 },
];

let testDir: string;
const openClients = new Set<DbClient>();

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function databasePath(...segments: string[]): string {
  return path.join(testDir, ...segments);
}

function openTracked(file: string): DbClient {
  const client = openDatabase(file);
  openClients.add(client);
  const resolved = path.resolve(client.path);
  expect(isInside(tmpdir(), resolved), `${resolved} must be under the temp dir`).toBe(true);
  expect(isInside(repositoryDataDir, resolved), `${resolved} must not be in data/`).toBe(false);
  return client;
}

function migrateAndOpen(file: string): DbClient {
  const client = openTracked(file);
  migrateDatabase(client);
  return client;
}

function seedAndOpen(file: string): DbClient {
  const client = migrateAndOpen(file);
  seedDatabase(client);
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

function countRows(client: DbClient, table: string): number {
  const row = client.sqlite.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as {
    count: number;
  };
  return row.count;
}

function readCategories(client: DbClient): CategoryRow[] {
  const rows = client.sqlite
    .prepare("SELECT id, slug, name_fr, sort_order FROM categories ORDER BY sort_order ASC, id ASC")
    .all() as Array<{ id: string; slug: string; name_fr: string; sort_order: number }>;
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    nameFr: row.name_fr,
    sortOrder: row.sort_order,
  }));
}

function foreignKeyViolations(client: DbClient): unknown[] {
  return client.sqlite.pragma("foreign_key_check") as unknown[];
}

// Every table except categories must be empty after seeding or after a reset in M1-04.
function expectCleanSeededState(client: DbClient): void {
  expect(tableNames(client)).toEqual(expectedTables);
  expect(readCategories(client)).toEqual(expectedCategories);

  for (const table of requiredTables) {
    if (table === "categories") {
      expect(countRows(client, table), "categories must have exactly 8 rows").toBe(8);
    } else {
      expect(countRows(client, table), `${table} must be empty`).toBe(0);
    }
  }

  expect(foreignKeyViolations(client)).toEqual([]);
}

function insertExtraRows(client: DbClient): void {
  client.sqlite
    .prepare("INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)")
    .run("user-extra", "extra@example.com", "password-hash", "Utilisateur Extra");
  client.sqlite
    .prepare("INSERT INTO categories (id, slug, name_fr, sort_order) VALUES (?, ?, ?, ?)")
    .run("cat_extra", "extra", "Extra", 999);
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function stdoutLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

type CliResult = {
  status: number | null;
  stdout: string;
  stderr: string;
};

function runTsx(args: string[], env: Record<string, string>): CliResult {
  const result = spawnSync(tsxBinary, args, {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "test", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function repositoryDataSnapshot(): string[] {
  const entries: string[] = [];

  if (!existsSync(repositoryDataDir)) {
    return entries;
  }

  const walk = (dir: string, prefix: string): void => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const stats = statSync(full);
      if (stats.isDirectory()) {
        entries.push(`${relative}/`);
        walk(full, relative);
      } else {
        entries.push(`${relative}:${stats.size}:${stats.mtimeMs}`);
      }
    }
  };

  entries.push("data/");
  walk(repositoryDataDir, "");
  return entries;
}

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), "souk-seed-reset-"));
});

afterEach(() => {
  for (const client of openClients) {
    closeDatabase(client);
  }
  openClients.clear();
  rmSync(testDir, { recursive: true, force: true });
  expect(existsSync(testDir)).toBe(false);
});

describe("seedDatabase", () => {
  it("seeds exactly the eight fixed categories and no other rows on a fresh database", () => {
    const client = seedAndOpen(databasePath("seed", "fresh.db"));

    expectCleanSeededState(client);
  });

  it("is idempotent: seeding twice keeps exactly eight categories with unchanged values", () => {
    const client = migrateAndOpen(databasePath("seed", "twice.db"));

    seedDatabase(client);
    const first = readCategories(client);
    seedDatabase(client);
    const second = readCategories(client);

    expect(first).toEqual(expectedCategories);
    expect(second).toEqual(first);
    expect(countRows(client, "categories")).toBe(8);

    for (const table of requiredTables) {
      if (table === "categories") continue;
      expect(countRows(client, table), `${table} must stay empty`).toBe(0);
    }
    expect(foreignKeyViolations(client)).toEqual([]);
  });

  it("produces identical category rows in two independent fresh databases", () => {
    const first = seedAndOpen(databasePath("seed", "determinism-a.db"));
    const second = seedAndOpen(databasePath("seed", "determinism-b.db"));

    expect(path.resolve(first.path)).not.toBe(path.resolve(second.path));
    expect(readCategories(first)).toEqual(expectedCategories);
    expect(readCategories(second)).toEqual(expectedCategories);
    expect(readCategories(first)).toEqual(readCategories(second));
  });
});

describe("resetDatabase", () => {
  it("recreates a clean schema and removes prior rows from an existing database", () => {
    const file = databasePath("reset", "dirty.db");
    const dirty = seedAndOpen(file);
    insertExtraRows(dirty);
    expect(countRows(dirty, "users")).toBe(1);
    expect(countRows(dirty, "categories")).toBe(9);
    dispose(dirty);

    const junkWrites = Buffer.alloc(64, 0x5a);
    writeFileSync(`${file}-wal`, junkWrites);
    writeFileSync(`${file}-shm`, junkWrites);

    resetDatabase(file);

    expect(existsSync(file)).toBe(true);
    for (const suffix of ["-wal", "-shm"]) {
      const sibling = `${file}${suffix}`;
      if (existsSync(sibling)) {
        expect(readFileSync(sibling).equals(junkWrites), `${sibling} was not deleted`).toBe(false);
      }
    }

    const client = openTracked(file);
    expectCleanSeededState(client);
  });

  it("creates a valid seeded database when the path does not exist", () => {
    const file = databasePath("missing", "nested", "souk.db");
    expect(existsSync(file)).toBe(false);

    resetDatabase(file);

    expect(existsSync(file)).toBe(true);
    expectCleanSeededState(openTracked(file));
  });

  it("is repeatable and deterministic: resetting twice leaves the same clean state", () => {
    const file = databasePath("repeat", "souk.db");

    resetDatabase(file);
    const afterFirstReset = openTracked(file);
    const firstCategories = readCategories(afterFirstReset);
    dispose(afterFirstReset);

    const dirty = openTracked(file);
    insertExtraRows(dirty);
    dispose(dirty);

    resetDatabase(file);
    const afterSecondReset = openTracked(file);

    expect(readCategories(afterSecondReset)).toEqual(firstCategories);
    expectCleanSeededState(afterSecondReset);
  });
});

describe("package scripts", () => {
  it("exposes db:seed and db:reset scripts wired to the seed and reset modules", () => {
    const raw = readFileSync(path.join(repoRoot, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    const seedScript = pkg.scripts?.["db:seed"];
    const resetScript = pkg.scripts?.["db:reset"];

    expect(seedScript).toBeDefined();
    expect(resetScript).toBeDefined();
    expect(seedScript ?? "").toContain("src/db/seed.ts");
    expect(resetScript ?? "").toContain("src/db/reset.ts");
  });
});

describe("CLI entry points", () => {
  it("runs the seed CLI from DATABASE_PATH and does not touch repository data", () => {
    const file = databasePath("cli", "seed.db");
    dispose(migrateAndOpen(file));

    const before = repositoryDataSnapshot();
    const result = runTsx(["src/db/seed.ts"], { DATABASE_PATH: file });

    expect(result.status).toBe(0);
    expect(stdoutLines(result.stdout)).toHaveLength(1);
    expect(repositoryDataSnapshot()).toEqual(before);
    expectCleanSeededState(openTracked(file));
  });

  it("runs the reset CLI from DATABASE_PATH and does not touch repository data", () => {
    const file = databasePath("cli", "reset.db");

    const before = repositoryDataSnapshot();
    const result = runTsx(["src/db/reset.ts"], { DATABASE_PATH: file });

    expect(result.status).toBe(0);
    expect(stdoutLines(result.stdout)).toHaveLength(1);
    expect(repositoryDataSnapshot()).toEqual(before);
    expectCleanSeededState(openTracked(file));
  });

  it.each(["seed", "reset"])("does not run the %s CLI when the module is imported", (name) => {
    const file = databasePath("cli", `${name}-import.db`);
    dispose(migrateAndOpen(file));
    const beforeHash = sha256(file);

    const moduleUrl = pathToFileURL(path.join(repoRoot, "src", "db", `${name}.ts`)).href;
    const harness = databasePath("cli", `${name}-import-harness.mts`);
    writeFileSync(
      harness,
      `await import(${JSON.stringify(moduleUrl)});\nconsole.log("imported");\n`,
    );

    const result = runTsx([harness], { DATABASE_PATH: file });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("imported");
    expect(sha256(file)).toBe(beforeHash);

    const client = openTracked(file);
    expect(tableNames(client)).toEqual(expectedTables);
    expect(countRows(client, "categories")).toBe(0);
  });
});
