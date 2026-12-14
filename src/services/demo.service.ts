import { rmSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, withTransaction } from "../db/client.js";
import {
  DEMO_ADMIN_ID,
  DEMO_HAMZA_ID,
  DEMO_VERIFIED_EMAILS,
  type DemoSeedCounts,
  seedDemoDatabase,
} from "../db/demo-seed.js";
import { migrateDatabase } from "../db/migrate.js";
import { auditLog, users } from "../db/schema.js";
import { seedDatabase } from "../db/seed.js";
import { appError } from "../domain/errors.js";
import { type Clock, createClock } from "../lib/clock.js";
import { type Crypto, createCrypto } from "../lib/crypto.js";
import { createFiles } from "../lib/files.js";
import { type AuthService, type AuthSession, createAuthService } from "./auth.service.js";
import { createEmailTokenService, type EmailTokenService } from "./email-token.service.js";
import { createListingSweepTasks, createOrderSweepTasks } from "./sweep.service.js";

export type { DemoSeedCounts };

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type DemoTimeInput = {
  action: "advance" | "reset";
  hours?: number;
  days?: number;
};

export type DemoTimeAffected = {
  listings_expired: number;
  offers_expired: number;
  orders_auto_cancelled: number;
  orders_auto_confirmed: number;
  escrow_released: number;
};

export type DemoTimeResult = {
  now: number;
  offset_ms: number;
  affected: DemoTimeAffected;
};

export type DemoLoginInput = {
  previousSessionToken?: string | null;
  ip?: string | null;
  userAgent?: string | null;
};

const DEMO_LOGIN_EMAILS = new Map<string, string>([
  ["admin", "admin@souk.ma"],
  ["amina", "amina@souk.ma"],
  ["youssef", "youssef@souk.ma"],
  ["salma", "salma@souk.ma"],
  ["karim", "karim@souk.ma"],
  ["fatima", "fatima@souk.ma"],
  ["mehdi", "mehdi@souk.ma"],
  ["nadia", "nadia@souk.ma"],
]);

export type DemoService = {
  resetDemo(): DemoSeedCounts;
  timeTravel(userId: string, input: DemoTimeInput): DemoTimeResult;
  loginDemoAccount(accountKey: string, input: DemoLoginInput): AuthSession;
};

export type CreateDemoServiceOptions = {
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  emailTokens: EmailTokenService;
  auth: AuthService;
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

function issueDemoSeedTokens(emailTokens: EmailTokenService): void {
  emailTokens.issueVerification(DEMO_HAMZA_ID);
  for (const email of DEMO_VERIFIED_EMAILS) {
    emailTokens.requestPasswordReset(email);
  }
}

export function createDemoService(options: CreateDemoServiceOptions): DemoService {
  const { client, config, clock, crypto, emailTokens, auth } = options;
  const sweepTasks = [
    ...createListingSweepTasks(client, crypto),
    ...createOrderSweepTasks(client, crypto),
  ];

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
      issueDemoSeedTokens(emailTokens);
      return counts;
    },

    timeTravel(userId, input) {
      return withTransaction(client, (db) => {
        const actor = db.select({ role: users.role }).from(users).where(eq(users.id, userId)).get();
        if (actor === undefined || actor.role !== "ADMIN") {
          throw appError("FORBIDDEN");
        }

        let deltaMs = 0;
        let action: string;
        if (input.action === "advance") {
          deltaMs = (input.hours ?? 0) * HOUR_MS + (input.days ?? 0) * DAY_MS;
          clock.advance(deltaMs);
          action = "DEMO_TIME_ADVANCE";
        } else {
          clock.reset();
          action = "DEMO_TIME_RESET";
        }

        const now = clock.now();
        const results = sweepTasks.map((task) => task(db, now));
        const affected: DemoTimeAffected = {
          listings_expired: results[0] ?? 0,
          offers_expired: results[1] ?? 0,
          orders_auto_cancelled: results[2] ?? 0,
          orders_auto_confirmed: results[3] ?? 0,
          escrow_released: results[4] ?? 0,
        };

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: userId,
            action,
            entityType: "APP",
            entityId: "demo",
            metadataJson:
              action === "DEMO_TIME_ADVANCE" ? JSON.stringify({ delta_ms: deltaMs }) : null,
            createdAt: now,
          })
          .run();

        return { now, offset_ms: clock.getOffsetMs(), affected };
      });
    },

    loginDemoAccount(accountKey, input) {
      const email = DEMO_LOGIN_EMAILS.get(accountKey);
      if (email === undefined) {
        throw appError("NOT_FOUND");
      }

      const session = auth.loginAsUser({
        email,
        previousSessionToken: input.previousSessionToken ?? null,
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
      });

      client.db
        .insert(auditLog)
        .values({
          id: crypto.randomUuid(),
          actorId: session.user.id,
          action: "DEMO_LOGIN",
          entityType: "USER",
          entityId: session.user.id,
          metadataJson: JSON.stringify({ account_key: accountKey }),
          ip: null,
          createdAt: clock.now(),
        })
        .run();

      return session;
    },
  };
}

export function ensureDemoSeeded(client: DbClient, config: Config): void {
  if (!config.demoMode) {
    return;
  }

  const demoAdmin = client.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, DEMO_ADMIN_ID))
    .get();
  if (demoAdmin !== undefined) {
    return;
  }

  const clock = createClock(client);
  const crypto = createCrypto();
  const auth = createAuthService({ client, crypto, clock, config });
  const emailTokens = createEmailTokenService({ client, crypto, clock, config, auth });

  seedDatabase(client);
  seedDemoDatabase(client, { clock, crypto, files: createFiles(config.uploadDir) });
  issueDemoSeedTokens(emailTokens);
}
