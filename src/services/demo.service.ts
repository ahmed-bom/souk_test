import { rmSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import {
  DEMO_HAMZA_ID,
  DEMO_VERIFIED_EMAILS,
  type DemoSeedCounts,
  seedDemoDatabase,
} from "../db/demo-seed.js";
import { migrateDatabase } from "../db/migrate.js";
import { seedDatabase } from "../db/seed.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createFiles } from "../lib/files.js";
import type { EmailTokenService } from "./email-token.service.js";

export type { DemoSeedCounts };

export type DemoService = {
  resetDemo(): DemoSeedCounts;
};

export type CreateDemoServiceOptions = {
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  emailTokens: EmailTokenService;
};

const WIPE_TABLES = [
  "reviews",
  "disputes",
  "orders",
  "offers",
  "listing_images",
  "listings",
  "kyc_submissions",
  "email_tokens",
  "sessions",
  "notifications",
  "email_outbox",
  "ledger_entries",
  "ledger_transactions",
  "ledger_accounts",
  "audit_log",
  "idempotency_keys",
  "app_settings",
  "users",
  "categories",
] as const;

function wipeAllTables(client: DbClient): void {
  client.sqlite.pragma("foreign_keys = OFF");
  try {
    for (const table of WIPE_TABLES) {
      client.sqlite.prepare(`DELETE FROM ${table}`).run();
    }
  } finally {
    client.sqlite.pragma("foreign_keys = ON");
  }
  const violations = client.sqlite.pragma("foreign_key_check") as unknown[];
  if (violations.length > 0) {
    throw new Error("Demo reset left foreign-key violations after wiping tables");
  }
}

function clearUploadContents(config: Config): void {
  for (const dir of ["listings", "kyc"] as const) {
    rmSync(path.join(path.resolve(config.uploadDir), dir), { recursive: true, force: true });
  }
}

export function createDemoService(options: CreateDemoServiceOptions): DemoService {
  const { client, config, clock, crypto, emailTokens } = options;

  return {
    resetDemo() {
      wipeAllTables(client);
      migrateDatabase(client);
      seedDatabase(client);
      clearUploadContents(config);
      const counts = seedDemoDatabase(client, {
        clock,
        crypto,
        files: createFiles(config.uploadDir),
      });
      emailTokens.issueVerification(DEMO_HAMZA_ID);
      for (const email of DEMO_VERIFIED_EMAILS) {
        emailTokens.requestPasswordReset(email);
      }
      return counts;
    },
  };
}
