import { mkdirSync } from "node:fs";
import path from "node:path";
import { Effect, type Layer } from "effect";
import { type Config, loadConfig } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type AppServices, createAppLayer } from "../../src/services/layers.js";
import { assertOutsideRepositoryData, createTestDb } from "./db.js";

export const DEFAULT_TEST_REAL_NOW = Date.UTC(2026, 0, 15, 12, 0, 0, 0);

export type TestApp = {
  client: DbClient;
  config: Config;
  layer: Layer.Layer<AppServices>;
  clock: Clock;
  dbPath: string;
  dir: string;
  uploadDir: string;
  setRealNow(epochMs: number): void;
  advanceClockMs(deltaMs: number): void;
  run<A, E>(effect: Effect.Effect<A, E, AppServices>): Promise<A>;
  cleanup(): void;
};

export type CreateTestAppOptions = {
  realNow?: number;
  env?: Record<string, string | undefined>;
};

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

/**
 * Build a deterministic test config with the database and uploads in a temp dir.
 */
export function createTestConfig(
  dbPath: string,
  uploadDir: string,
  env: Record<string, string | undefined> = {},
): Config {
  assertOutsideRepositoryData(dbPath);
  assertOutsideRepositoryData(uploadDir);

  const config = loadConfig({
    NODE_ENV: "test",
    BASE_URL: "http://localhost:3000",
    LOG_LEVEL: "error",
    ...env,
    DATABASE_PATH: dbPath,
    UPLOAD_DIR: uploadDir,
  });

  assertOutsideRepositoryData(config.databasePath);
  assertOutsideRepositoryData(config.uploadDir);
  return config;
}

/**
 * Build the live Effect test context: real database, real services, and a clock
 * whose real-time source is fully controlled by the test.
 */
export function createTestApp(options: CreateTestAppOptions = {}): TestApp {
  const testDb = createTestDb();

  try {
    const uploadDir = path.join(testDb.dir, "uploads");
    assertOutsideRepositoryData(uploadDir);
    mkdirSync(uploadDir, { recursive: true });

    const config = createTestConfig(testDb.dbPath, uploadDir, options.env);
    if (path.resolve(config.databasePath) !== path.resolve(testDb.dbPath)) {
      throw new Error("Test config must point at the temporary test database");
    }

    let realNow = options.realNow ?? DEFAULT_TEST_REAL_NOW;
    assertSafeInteger(realNow, "realNow");

    const currentRealNow = (): number => realNow;
    const clock = createClock(testDb.client, currentRealNow);
    const layer = createAppLayer({ config, client: testDb.client, realNow: currentRealNow });

    return {
      client: testDb.client,
      config,
      layer,
      clock,
      dbPath: testDb.dbPath,
      dir: testDb.dir,
      uploadDir,
      setRealNow(epochMs) {
        assertSafeInteger(epochMs, "realNow");
        realNow = epochMs;
      },
      advanceClockMs(deltaMs) {
        assertSafeInteger(deltaMs, "deltaMs");
        const next = realNow + deltaMs;
        assertSafeInteger(next, "realNow");
        realNow = next;
      },
      run(effect) {
        return Effect.runPromise(Effect.provide(effect, layer));
      },
      cleanup() {
        testDb.cleanup();
      },
    };
  } catch (error) {
    testDb.cleanup();
    throw error;
  }
}
