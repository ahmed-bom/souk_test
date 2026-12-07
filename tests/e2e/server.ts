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
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_DIR, KYC_DOCUMENT_PATH } from "./env.js";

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
