import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { closeDatabase, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { kycSubmissions, users } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { createCrypto } from "../../src/lib/crypto.js";
import type { RateLimiter } from "../../src/lib/rate-limit.js";
import { assertOutsideRepositoryData } from "../helpers/db.js";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_DIR,
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_NON_KYC_EMAIL,
  E2E_WALLET_PASSWORD,
  KYC_DOCUMENT_PATH,
} from "./env.js";

const ADMIN_KYC_DOCUMENT_PATH = "kyc/admin-e2e.jpg";

/**
 * E2E specs exercise page behavior, not throttling. Rate-limit behavior is
 * covered by the unit, integration, and security suites, so the E2E server
 * injects a permissive limiter and repeated form submissions stay deterministic.
 */
const permissiveRateLimiter: RateLimiter = {
  check() {
    return { allowed: true, retryAfterMs: 0, remaining: Number.MAX_SAFE_INTEGER };
  },
  reset() {},
};

type WalletSeed = {
  email: string;
  name: string;
  kycStatus: "APPROVED" | "NOT_SUBMITTED";
};

/**
 * Wallet tests must not depend on the registration/verification/KYC UI. These
 * users are verified and (except the non-KYC case) KYC-approved, with no ledger
 * postings, so their wallet starts at zero.
 */
function seedWalletUsers(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const usersToSeed: WalletSeed[] = [
    { email: E2E_WALLET_FLOW_CHROMIUM_EMAIL, name: "Portefeuille Chromium", kycStatus: "APPROVED" },
    { email: E2E_WALLET_FLOW_MOBILE_EMAIL, name: "Portefeuille Mobile", kycStatus: "APPROVED" },
    { email: E2E_WALLET_EMPTY_EMAIL, name: "Portefeuille Vide", kycStatus: "APPROVED" },
    { email: E2E_WALLET_NON_KYC_EMAIL, name: "Portefeuille Sans KYC", kycStatus: "NOT_SUBMITTED" },
  ];

  for (const seed of usersToSeed) {
    client.db
      .insert(users)
      .values({
        id: crypto.randomUuid(),
        email: seed.email,
        passwordHash: crypto.hashPassword(E2E_WALLET_PASSWORD),
        name: seed.name,
        role: "USER",
        status: "ACTIVE",
        emailVerifiedAt: now,
        kycStatus: seed.kycStatus,
        welcomeBonusGrantedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
}

function seedAdmin(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const adminId = crypto.randomUuid();

  client.db
    .insert(users)
    .values({
      id: adminId,
      email: E2E_ADMIN_EMAIL,
      passwordHash: crypto.hashPassword(E2E_ADMIN_PASSWORD),
      name: "Admin E2E",
      role: "ADMIN",
      status: "ACTIVE",
      emailVerifiedAt: now,
      kycStatus: "APPROVED",
      welcomeBonusGrantedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  client.db
    .insert(kycSubmissions)
    .values({
      id: crypto.randomUuid(),
      userId: adminId,
      fullName: "Admin E2E",
      idType: "CIN",
      idNumber: "ADMIN-E2E",
      documentPath: ADMIN_KYC_DOCUMENT_PATH,
      documentMime: "image/jpeg",
      status: "APPROVED",
      reviewedBy: adminId,
      reviewedAt: now,
      createdAt: now,
    })
    .run();
}

const config = loadConfig(process.env);

assertOutsideRepositoryData(config.databasePath);
assertOutsideRepositoryData(config.uploadDir);
assertOutsideRepositoryData(E2E_DIR);

// Always start from a fresh migrated and seeded database and upload root.
rmSync(E2E_DIR, { recursive: true, force: true });
mkdirSync(path.dirname(path.resolve(config.databasePath)), { recursive: true });
mkdirSync(path.dirname(path.resolve(config.uploadDir)), { recursive: true });

// The seeded admin's approved submission must have a readable document.
const adminDocumentFile = path.join(path.resolve(config.uploadDir), ADMIN_KYC_DOCUMENT_PATH);
mkdirSync(path.dirname(adminDocumentFile), { recursive: true });
copyFileSync(KYC_DOCUMENT_PATH, adminDocumentFile);

const client = openDatabase(config.databasePath);
migrateDatabase(client);
seedDatabase(client);
seedAdmin(client);
seedWalletUsers(client);

const app = createApp({ config, client, rateLimiter: permissiveRateLimiter });
const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Souk E2E listening on http://127.0.0.1:${info.port}`);
});

function shutdown(): void {
  server.close(() => {
    closeDatabase(client);
    process.exit(0);
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
