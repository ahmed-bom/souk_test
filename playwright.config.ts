import { defineConfig, devices } from "@playwright/test";
import { E2E_BASE_URL, E2E_DB_PATH, E2E_DIR, E2E_PORT, E2E_UPLOAD_DIR } from "./tests/e2e/env.js";

// Expose the run to spec workers. The shared module computes the same values if
// the config is evaluated in a separate loader process.
process.env.SOUK_E2E_BASE_URL = E2E_BASE_URL;
process.env.SOUK_E2E_DB_PATH = E2E_DB_PATH;
process.env.SOUK_E2E_UPLOAD_DIR = E2E_UPLOAD_DIR;
process.env.SOUK_E2E_DIR = E2E_DIR;

const workers = process.env.CI ? 1 : undefined;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: true,
  retries: process.env.CI ? 2 : 0,
  ...(workers !== undefined ? { workers } : {}),
  reporter: [["list"], ["html", { open: "never" }]],
  globalTeardown: "./tests/e2e/teardown.ts",
  use: {
    baseURL: E2E_BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npx tsx tests/e2e/server.ts",
    url: `${E2E_BASE_URL}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      NODE_ENV: "test",
      DEMO_MODE: "true",
      PORT: String(E2E_PORT),
      BASE_URL: E2E_BASE_URL,
      DATABASE_PATH: E2E_DB_PATH,
      UPLOAD_DIR: E2E_UPLOAD_DIR,
      LOG_LEVEL: "error",
      SOUK_E2E_BASE_URL: E2E_BASE_URL,
      SOUK_E2E_DB_PATH: E2E_DB_PATH,
      SOUK_E2E_UPLOAD_DIR: E2E_UPLOAD_DIR,
      SOUK_E2E_DIR: E2E_DIR,
    },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "mobile",
      use: { ...devices["Pixel 7"] },
    },
  ],
});
