import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { Config } from "../../src/config.js";
import { closeDatabase, type DbClient } from "../../src/db/client.js";
import { assertOutsideRepositoryData, createTestConfig, createTestDb } from "../helpers/index.js";

// M1-10 fixed contract (manager-defined):
// - createApp({ config, client, realNow? }) builds the Hono app with no business routes.
// - GET /healthz -> 200 { "status": "ok" }.
// - GET /readyz -> 200 { "status": "ready" } with a live database; 503 with the standard
//   INTERNAL_ERROR envelope when the SELECT 1 probe fails.
// - Every response has a server-generated UUID X-Request-ID and the fixed security headers.
// - HSTS is only sent when config.nodeEnv is "production".
// - Unknown routes return 404 with the standard NOT_FOUND envelope.
// - src/index.ts loads config, opens the database, migrates, builds the app, and listens.
//
// Tests use a real temporary SQLite file, the real migrations, and a real Hono app.
// No repository data/, no mocked domain, service, or database.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tsxBinary = path.join(repoRoot, "node_modules", ".bin", "tsx");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; " +
  "script-src 'self'; style-src 'self'";

const SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-frame-options": "DENY",
} as const;

const HSTS_VALUE = "max-age=31536000; includeSubDomains";
// Coverage instrumentation runs the child server alongside every Vitest worker;
// keep a generous startup budget without weakening the health assertion.
const SMOKE_START_TIMEOUT_MS = 20_000;
const SMOKE_STOP_TIMEOUT_MS = 5_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type HttpTestApp = {
  app: Hono;
  client: DbClient;
  config: Config;
  dbPath: string;
  dir: string;
  uploadDir: string;
  cleanup(): void;
};

const disposables: Array<{ cleanup(): void }> = [];

function track<T extends { cleanup(): void }>(value: T): T {
  disposables.push(value);
  return value;
}

function makeHttpApp(env: Record<string, string | undefined> = {}): HttpTestApp {
  const db = track(createTestDb());

  try {
    const uploadDir = path.join(db.dir, "uploads");
    assertOutsideRepositoryData(uploadDir);
    const config = createTestConfig(db.dbPath, uploadDir, env);
    return {
      app: createApp({ config, client: db.client }),
      client: db.client,
      config,
      dbPath: db.dbPath,
      dir: db.dir,
      uploadDir,
      cleanup: db.cleanup,
    };
  } catch (error) {
    db.cleanup();
    throw error;
  }
}

function expectSecurityHeaders(response: Response, options: { hsts?: boolean } = {}): string {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), `${name} must be present`).toBe(value);
  }

  expect(response.headers.get("x-powered-by"), "X-Powered-By must be absent").toBeNull();

  if (options.hsts === true) {
    expect(response.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
  } else {
    expect(response.headers.get("strict-transport-security")).toBeNull();
  }

  const requestId = response.headers.get("x-request-id");
  expect(requestId, "X-Request-ID must be present").not.toBeNull();
  expect(requestId).toMatch(UUID_RE);
  return requestId as string;
}

function expectErrorEnvelope(body: unknown, code: string, requestId: string): ErrorEnvelope {
  expect(body).toBeTypeOf("object");
  expect(body).not.toBeNull();

  const envelope = body as ErrorEnvelope;
  expect(envelope.error).toBeTypeOf("object");
  expect(Object.keys(envelope.error).sort()).toEqual(["code", "details", "message", "request_id"]);
  expect(envelope.error.code).toBe(code);
  expect(envelope.error.details).toEqual({});
  expect(typeof envelope.error.message).toBe("string");
  expect(envelope.error.message.length).toBeGreaterThan(0);
  expect(envelope.error.request_id).toBe(requestId);
  return envelope;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Could not determine a free TCP port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForHealth(
  child: ChildProcess,
  port: number,
  output: string[],
): Promise<Response> {
  const url = `http://127.0.0.1:${port}/healthz`;
  const deadline = Date.now() + SMOKE_START_TIMEOUT_MS;
  let lastError = "server did not answer";

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`src/index.ts exited early with code ${child.exitCode}\n${output.join("")}`);
    }

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.status === 200) {
        return response;
      }
      lastError = `GET /healthz returned ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    `src/index.ts did not serve /healthz within ${SMOKE_START_TIMEOUT_MS}ms: ${lastError}\n${output.join("")}`,
  );
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  child.kill("SIGTERM");
  const forceKill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, SMOKE_STOP_TIMEOUT_MS);

  await exited;
  clearTimeout(forceKill);
}

afterEach(() => {
  while (disposables.length > 0) {
    disposables.pop()?.cleanup();
  }
});

describe("GET /healthz", () => {
  it("returns the health body, all security headers, a UUID request id, and no X-Powered-By", async () => {
    const context = makeHttpApp();

    const response = await context.app.request("/healthz");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok" });
    expectSecurityHeaders(response, { hsts: false });
  });
});

describe("GET /readyz", () => {
  it("returns 200 ready with an open migrated database", async () => {
    const context = makeHttpApp();

    const response = await context.app.request("/readyz");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ready" });
    expectSecurityHeaders(response, { hsts: false });
  });

  it("returns 503 with the standard error envelope when the database probe fails", async () => {
    const context = makeHttpApp();
    closeDatabase(context.client);

    const response = await context.app.request("/readyz");

    expect(response.status).toBe(503);
    const requestId = expectSecurityHeaders(response, { hsts: false });
    const envelope = expectErrorEnvelope(await response.json(), "INTERNAL_ERROR", requestId);

    expect(envelope.error.message).toMatch(/erreur/i);

    const raw = JSON.stringify(envelope);
    expect(raw).not.toContain(context.dbPath);
    expect(raw).not.toContain("better-sqlite3");
    expect(raw).not.toContain("SQLITE_");
    expect(raw).not.toContain("The database connection is not open");
    expect(raw).not.toContain("stack");
    expect(envelope.error).not.toHaveProperty("stack");
  });
});

describe("unknown routes", () => {
  it("returns 404 with the standard NOT_FOUND envelope and a request id", async () => {
    const context = makeHttpApp();

    const response = await context.app.request("/this-route-does-not-exist");

    expect(response.status).toBe(404);
    const requestId = expectSecurityHeaders(response, { hsts: false });
    const envelope = expectErrorEnvelope(await response.json(), "NOT_FOUND", requestId);

    expect(envelope.error.message.length).toBeGreaterThan(0);
  });
});

describe("request ids", () => {
  it("generates a unique UUID for every response and always echoes it in the header", async () => {
    const context = makeHttpApp();

    const responses = await Promise.all([
      context.app.request("/healthz"),
      context.app.request("/healthz"),
      context.app.request("/readyz"),
      context.app.request("/missing-one"),
      context.app.request("/missing-two"),
    ]);

    const requestIds = responses.map((response) => {
      const requestId = response.headers.get("x-request-id");
      expect(requestId).toMatch(UUID_RE);
      return requestId as string;
    });

    expect(new Set(requestIds).size).toBe(responses.length);
  });
});

describe("HSTS", () => {
  it("is absent in test and development but present in a local production demo", async () => {
    const testContext = makeHttpApp();
    expect(testContext.config.nodeEnv).toBe("test");
    expectSecurityHeaders(await testContext.app.request("/healthz"), { hsts: false });

    const developmentContext = makeHttpApp({ NODE_ENV: "development" });
    expect(developmentContext.config.nodeEnv).toBe("development");
    expectSecurityHeaders(await developmentContext.app.request("/healthz"), { hsts: false });

    const productionContext = makeHttpApp({
      NODE_ENV: "production",
      DEMO_MODE: "true",
      COOKIE_SECURE: "false",
      BASE_URL: "http://localhost:3000",
    });
    expect(productionContext.config.nodeEnv).toBe("production");
    expect(productionContext.config.demoMode).toBe(true);

    const health = await productionContext.app.request("/healthz");
    expect(health.status).toBe(200);
    expectSecurityHeaders(health, { hsts: true });

    const notFound = await productionContext.app.request("/missing-in-production");
    expect(notFound.status).toBe(404);
    expectSecurityHeaders(notFound, { hsts: true });
  });
});

describe("src/index.ts", () => {
  it("starts the server on the configured port and serves /healthz", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "souk-app-smoke-"));
    const output: string[] = [];
    let child: ChildProcess | undefined;

    try {
      assertOutsideRepositoryData(dir);

      const dbPath = path.join(dir, "souk.db");
      const uploadDir = path.join(dir, "uploads");
      assertOutsideRepositoryData(dbPath);
      assertOutsideRepositoryData(uploadDir);

      const port = await getFreePort();

      child = spawn(tsxBinary, ["src/index.ts"], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NODE_ENV: "test",
          PORT: String(port),
          BASE_URL: `http://127.0.0.1:${port}`,
          DATABASE_PATH: dbPath,
          UPLOAD_DIR: uploadDir,
          DEMO_MODE: "true",
          LOG_LEVEL: "error",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));

      const response = await waitForHealth(child, port, output);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
      expect(response.headers.get("x-request-id")).toMatch(UUID_RE);
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      if (child !== undefined) {
        await stopChild(child);
      }
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir), "temporary smoke-test directory must be removed").toBe(false);
    }
  }, 30_000);
});
