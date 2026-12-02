import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import * as schema from "../../src/db/schema.js";
import { createClock } from "../../src/lib/clock.js";
import { runSweep, type SweepTask } from "../../src/services/sweep.service.js";

// M1-07 fixed contract (manager-defined):
// - createClock(client, realNow?) reads demo_clock_offset_ms from app_settings on every call.
// - now() = realNow() + offset; missing offset = 0; offset is stored as a JSON number.
// - setOffsetMs/advance require safe integers; advance adds to the current offset; reset sets 0.
// - runSweep runs one transaction, passes the same clock now to every task, sums counts, and
//   returns { sweptAt: now, processed }. An empty sweep is idempotent. A throwing task rolls
//   back every write and propagates the error.
//
// Tests use real temporary SQLite files and the real clock/sweep code. The only test double is
// the injected realNow function, which is the approved clock edge.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryDataDir = path.resolve(repoRoot, "data");

const OFFSET_KEY = "demo_clock_offset_ms";
const REAL_NOW = Date.UTC(2026, 0, 16, 12, 0, 0, 0);

let testDir: string;
let dbSequence = 0;
const openClients = new Set<DbClient>();

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function createTestDb(): DbClient {
  const client = openDatabase(path.join(testDir, `clock-sweep-${dbSequence}.db`));
  dbSequence += 1;
  openClients.add(client);

  const resolved = path.resolve(client.path);
  expect(isInside(tmpdir(), resolved), `${resolved} must be under the temp dir`).toBe(true);
  expect(isInside(repositoryDataDir, resolved), `${resolved} must not be in data/`).toBe(false);
  expect(resolved).not.toBe(path.resolve(repositoryDataDir));

  migrateDatabase(client);
  return client;
}

function readSetting(client: DbClient, key: string): string | undefined {
  const row = client.sqlite.prepare("SELECT value_json FROM app_settings WHERE key = ?").get(key) as
    | { value_json: string }
    | undefined;
  return row?.value_json;
}

function requireSetting(client: DbClient, key: string): string {
  const value = readSetting(client, key);
  if (value === undefined) {
    throw new Error(`expected app_settings key ${key} to exist`);
  }
  return value;
}

function countSettings(client: DbClient): number {
  const row = client.sqlite.prepare("SELECT COUNT(*) AS count FROM app_settings").get() as {
    count: number;
  };
  return row.count;
}

function totalChanges(client: DbClient): number {
  const row = client.sqlite.prepare("SELECT total_changes() AS changes").get() as {
    changes: number;
  };
  return row.changes;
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
  testDir = mkdtempSync(path.join(tmpdir(), "souk-clock-sweep-"));
});

afterEach(() => {
  for (const client of openClients) {
    closeDatabase(client);
  }
  openClients.clear();
  rmSync(testDir, { recursive: true, force: true });
  expect(existsSync(testDir)).toBe(false);
});

describe("clock", () => {
  it("defaults to a zero offset on a fresh database", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);

    expect(clock.realNow()).toBe(REAL_NOW);
    expect(clock.getOffsetMs()).toBe(0);
    expect(clock.now()).toBe(REAL_NOW);
  });

  it("returns now as the injected real time plus the stored offset", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    const offset = 3 * 60 * 60 * 1000;

    clock.setOffsetMs(offset);

    expect(clock.realNow()).toBe(REAL_NOW);
    expect(clock.getOffsetMs()).toBe(offset);
    expect(clock.now()).toBe(REAL_NOW + offset);
  });

  it("stores the offset under demo_clock_offset_ms as a JSON number", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);

    clock.setOffsetMs(1234);

    const raw = requireSetting(client, OFFSET_KEY);
    const parsed: unknown = JSON.parse(raw);
    expect(parsed).toBe(1234);
    expect(typeof parsed).toBe("number");
  });

  it("sets, advances, and resets the offset", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);

    clock.setOffsetMs(60_000);
    expect(clock.getOffsetMs()).toBe(60_000);

    clock.advance(30_000);
    expect(clock.getOffsetMs()).toBe(90_000);
    expect(clock.now()).toBe(REAL_NOW + 90_000);

    clock.advance(1);
    expect(clock.getOffsetMs()).toBe(90_001);

    clock.reset();
    expect(clock.getOffsetMs()).toBe(0);
    expect(clock.now()).toBe(REAL_NOW);
  });

  it("persists the offset between two Clock instances and reads it on every call", () => {
    const client = createTestDb();
    const first = createClock(client, () => REAL_NOW);
    const second = createClock(client, () => REAL_NOW + 1_000);

    first.setOffsetMs(7_200_000);
    expect(second.getOffsetMs()).toBe(7_200_000);
    expect(second.now()).toBe(REAL_NOW + 1_000 + 7_200_000);

    second.setOffsetMs(1_000);
    expect(first.getOffsetMs()).toBe(1_000);
    expect(first.now()).toBe(REAL_NOW + 1_000);
  });

  it.each([
    1.5,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
  ])("rejects setOffsetMs(%s) and leaves the offset unchanged", (value) => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    clock.setOffsetMs(500);

    expect(() => clock.setOffsetMs(value)).toThrow();
    expect(clock.getOffsetMs()).toBe(500);
  });

  it.each([
    1.5,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
  ])("rejects advance(%s) and leaves the offset unchanged", (value) => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    clock.setOffsetMs(500);

    expect(() => clock.advance(value)).toThrow();
    expect(clock.getOffsetMs()).toBe(500);
  });
});

describe("runSweep", () => {
  it("returns the clock time and processes nothing for the default empty task list", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    clock.setOffsetMs(42_000);
    const changesBefore = totalChanges(client);

    const result = runSweep(client, clock);

    expect(result).toEqual({ sweptAt: REAL_NOW + 42_000, processed: 0 });
    expect(totalChanges(client)).toBe(changesBefore);
  });

  it("is idempotent when an empty sweep runs twice", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    const changesBefore = totalChanges(client);
    const settingsBefore = countSettings(client);

    expect(runSweep(client, clock)).toEqual({ sweptAt: REAL_NOW, processed: 0 });
    expect(runSweep(client, clock)).toEqual({ sweptAt: REAL_NOW, processed: 0 });

    expect(totalChanges(client)).toBe(changesBefore);
    expect(countSettings(client)).toBe(settingsBefore);
  });

  it("calls every task with the same offset now and sums the returned counts", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    clock.setOffsetMs(90_000);

    const seen: number[] = [];
    const tasks: readonly SweepTask[] = [
      (_db, now) => {
        seen.push(now);
        return 2;
      },
      (_db, now) => {
        seen.push(now);
        return 3;
      },
    ];

    const result = runSweep(client, clock, tasks);

    expect(result).toEqual({ sweptAt: REAL_NOW + 90_000, processed: 5 });
    expect(seen).toEqual([REAL_NOW + 90_000, REAL_NOW + 90_000]);
  });

  it("rolls back task writes and propagates the error when a task throws", () => {
    const client = createTestDb();
    const clock = createClock(client, () => REAL_NOW);
    clock.setOffsetMs(5_000);

    const failure = new Error("sweep task failure");
    const tasks: readonly SweepTask[] = [
      (db) => {
        db.insert(schema.appSettings).values({ key: "sweep-partial-write", valueJson: "1" }).run();
        return 1;
      },
      () => {
        throw failure;
      },
    ];

    const thrown = captureThrow(() => runSweep(client, clock, tasks));

    expect(thrown).toBe(failure);
    expect(readSetting(client, "sweep-partial-write")).toBeUndefined();
    expect(JSON.parse(requireSetting(client, OFFSET_KEY))).toBe(5_000);

    // The failed transaction must be closed so a later sweep can run.
    expect(runSweep(client, clock)).toEqual({ sweptAt: REAL_NOW + 5_000, processed: 0 });
  });
});

describe("temporary database isolation", () => {
  it("uses a temporary database file outside the repository data directory", () => {
    const client = createTestDb();
    const resolved = path.resolve(client.path);

    expect(existsSync(resolved)).toBe(true);
    expect(isInside(tmpdir(), resolved)).toBe(true);
    expect(isInside(repositoryDataDir, resolved)).toBe(false);
  });
});
