import { eq } from "drizzle-orm";
import { Schema } from "effect";
import type { DbClient, SoukDb } from "../db/client.js";
import { appSettings } from "../db/schema.js";

const OFFSET_KEY = "demo_clock_offset_ms";
const OFFSET_SCHEMA = Schema.fromJsonString(Schema.Number);

export type Clock = {
  now(): number;
  realNow(): number;
  getOffsetMs(): number;
  setOffsetMs(offsetMs: number): void;
  advance(deltaMs: number): void;
  reset(): void;
};

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

function readOffset(db: SoukDb): number {
  const row = db
    .select({ valueJson: appSettings.valueJson })
    .from(appSettings)
    .where(eq(appSettings.key, OFFSET_KEY))
    .get();

  if (row === undefined) {
    return 0;
  }

  const offset = Schema.decodeUnknownSync(OFFSET_SCHEMA)(row.valueJson);
  assertSafeInteger(offset, OFFSET_KEY);
  return offset;
}

function writeOffset(db: SoukDb, offsetMs: number): void {
  const valueJson = JSON.stringify(offsetMs);
  db.insert(appSettings)
    .values({ key: OFFSET_KEY, valueJson })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { valueJson, updatedAt: Date.now() },
    })
    .run();
}

export function createClock(client: DbClient, realNow: () => number = Date.now): Clock {
  return {
    now() {
      return realNow() + readOffset(client.db);
    },

    realNow,

    getOffsetMs() {
      return readOffset(client.db);
    },

    setOffsetMs(offsetMs) {
      assertSafeInteger(offsetMs, "offsetMs");
      writeOffset(client.db, offsetMs);
    },

    advance(deltaMs) {
      assertSafeInteger(deltaMs, "deltaMs");
      const nextOffset = readOffset(client.db) + deltaMs;
      assertSafeInteger(nextOffset, OFFSET_KEY);
      writeOffset(client.db, nextOffset);
    },

    reset() {
      writeOffset(client.db, 0);
    },
  };
}
