import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import type { Clock } from "../lib/clock.js";

export type SweepTask = (db: SoukDb, now: number) => number;

export type SweepResult = {
  sweptAt: number;
  processed: number;
};

export function runSweep(
  client: DbClient,
  clock: Clock,
  tasks: readonly SweepTask[] = [],
): SweepResult {
  return withTransaction(client, (db) => {
    const sweptAt = clock.now();
    let processed = 0;

    for (const task of tasks) {
      processed += task(db, sweptAt);
    }

    return { sweptAt, processed };
  });
}
