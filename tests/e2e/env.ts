import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Constants shared by the Playwright runner, the web server process, and every
 * spec worker. They are derived from the environment when it is set and have
 * deterministic per-user/per-port fallbacks so every process agrees on the same
 * paths. The server deletes and recreates the directory at startup, so each run
 * still starts from a fresh database.
 */
const DEFAULT_PORT = 4311;

function portFromEnv(): number {
  const raw = process.env.SOUK_E2E_PORT ?? String(DEFAULT_PORT);
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `SOUK_E2E_PORT must be an integer between 1 and 65535, got ${JSON.stringify(raw)}.`,
    );
  }
  return port;
}

export const E2E_PORT = portFromEnv();

export const E2E_BASE_URL = process.env.SOUK_E2E_BASE_URL ?? `http://127.0.0.1:${E2E_PORT}`;

const runId = typeof process.getuid === "function" ? String(process.getuid()) : "0";

export const E2E_DIR =
  process.env.SOUK_E2E_DIR ?? path.join(tmpdir(), `souk-e2e-${runId}-${E2E_PORT}`);

export const E2E_DB_PATH = process.env.SOUK_E2E_DB_PATH ?? path.join(E2E_DIR, "souk.db");

export const E2E_UPLOAD_DIR = process.env.SOUK_E2E_UPLOAD_DIR ?? path.join(E2E_DIR, "uploads");

export const E2E_ADMIN_EMAIL = "admin-e2e@souk.test";
export const E2E_ADMIN_PASSWORD = "Demo1234!";
export const E2E_USER_PASSWORD = "MotDePasse1";

export const E2E_WALLET_PASSWORD = "Demo1234!";
// The mutating wallet flow runs once per Playwright project; use one wallet per
// project so chromium and mobile cannot race on the same balances.
export const E2E_WALLET_FLOW_CHROMIUM_EMAIL = "wallet-flow-chromium@souk.test";
export const E2E_WALLET_FLOW_MOBILE_EMAIL = "wallet-flow-mobile@souk.test";
export const E2E_WALLET_EMPTY_EMAIL = "wallet-empty@souk.test";
export const E2E_WALLET_NON_KYC_EMAIL = "wallet-non-kyc@souk.test";

export const KYC_DOCUMENT_PATH = fileURLToPath(
  new URL("../fixtures/kyc-document.jpg", import.meta.url),
);
