import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { kycSubmissions, users } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { createCrypto } from "../../src/lib/crypto.js";
import {
  assertOutsideRepositoryData,
  CSRF_COOKIE,
  countRows,
  createKycSubmission,
  createUser,
  findSetCookie,
  requireSetCookie,
  SESSION_COOKIE,
  type UserRow,
} from "../helpers/index.js";

// HF-01 contract (TASKS.md "Hotfix HF-01", PLAN.md §2.3/§10.10/§12.2):
// - With DEMO_MODE=true (or unset, which defaults to true), server startup
//   seeds categories + the full demo dataset (9 users incl. admin@souk.ma,
//   20 listings, 8 categories) when no demo admin exists yet, WITHOUT wiping
//   pre-existing rows. Restarting never reseeds/duplicates.
// - With DEMO_MODE=false, startup never seeds demo accounts and one-click
//   demo login stays unavailable (404 DEMO_DISABLED).
// - A seeded admin can really log in with admin@souk.ma / Demo1234! (real
//   CSRF cookie flow) and GET /api/v1/me then reports role "admin".
// - A suspended demo admin still counts as seeded: restart starts healthy,
//   never reseeds, and never silently unsuspends the account.
//
// Tests spawn the real server (tsx src/index.ts, mirroring the smoke harness
// in app.test.ts) against a real temporary SQLite file. No domain/service/db
// mocks, no sleeps: startup readiness is polled on /healthz with a timeout.
// DB snapshots are read after the child stops, through a fresh real
// connection to the same file, so no concurrent writer is involved.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tsxBinary = path.join(repoRoot, "node_modules", ".bin", "tsx");

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const TEST_TIMEOUT_MS = 90_000;
const DEMO_PASSWORD = "Demo1234!";
const ADMIN_EMAIL = "admin@souk.ma";

const DEMO_EMAILS_SORTED = [
  "admin@souk.ma",
  "amina@souk.ma",
  "fatima@souk.ma",
  "hamza@souk.ma",
  "karim@souk.ma",
  "mehdi@souk.ma",
  "nadia@souk.ma",
  "salma@souk.ma",
  "youssef@souk.ma",
] as const;

type TempWorkspace = { dir: string; dbPath: string; uploadDir: string };

const workspaces: TempWorkspace[] = [];

function makeWorkspace(prefix: string): TempWorkspace {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  assertOutsideRepositoryData(dir);
  const dbPath = path.join(dir, "souk.db");
  const uploadDir = path.join(dir, "uploads");
  assertOutsideRepositoryData(dbPath);
  assertOutsideRepositoryData(uploadDir);
  const workspace = { dir, dbPath, uploadDir };
  workspaces.push(workspace);
  return workspace;
}

afterEach(() => {
  while (workspaces.length > 0) {
    const workspace = workspaces.pop();
    if (workspace !== undefined) {
      rmSync(workspace.dir, { recursive: true, force: true });
      expect(existsSync(workspace.dir), "temporary demo-bootstrap directory must be removed").toBe(
        false,
      );
    }
  }
});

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
  const deadline = Date.now() + START_TIMEOUT_MS;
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
    `src/index.ts did not serve /healthz within ${START_TIMEOUT_MS}ms: ${lastError}\n${output.join("")}`,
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
  }, STOP_TIMEOUT_MS);

  await exited;
  clearTimeout(forceKill);
}

type SpawnOptions = {
  dbPath: string;
  uploadDir: string;
  /** "true" | "false" pinned explicitly, or undefined to leave DEMO_MODE unset. */
  demoMode?: "true" | "false";
};

type ServerContext = { baseUrl: string; port: number };

async function withSpawnedServer(
  options: SpawnOptions,
  run: (context: ServerContext) => Promise<void>,
): Promise<void> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    BASE_URL: baseUrl,
    DATABASE_PATH: options.dbPath,
    UPLOAD_DIR: options.uploadDir,
    LOG_LEVEL: "error",
  };
  if (options.demoMode === undefined) {
    delete env.DEMO_MODE;
  } else {
    env.DEMO_MODE = options.demoMode;
  }

  const output: string[] = [];
  const child = spawn(tsxBinary, ["src/index.ts"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));

  try {
    const health = await waitForHealth(child, port, output);
    expect(health.status, "spawned server /healthz").toBe(200);
    await run({ baseUrl, port });
  } finally {
    await stopChild(child);
  }
}

async function expectHealthy(baseUrl: string): Promise<void> {
  const response = await fetch(`${baseUrl}/healthz`);
  const text = await response.text();
  expect(response.status, `GET /healthz body: ${text}`).toBe(200);
  expect(JSON.parse(text) as unknown).toEqual({ status: "ok" });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function dataRecord(body: unknown): Record<string, unknown> {
  return recordOf(recordOf(body).data);
}

function errorCode(body: unknown): unknown {
  return recordOf(recordOf(body).error).code;
}

type CapturedResponse = {
  status: number;
  body: unknown;
  sessionCookieValue: string | null;
};

async function fetchSpawnedCsrf(baseUrl: string): Promise<{ token: string; cookie: string }> {
  const response = await fetch(`${baseUrl}/api/v1/csrf`);
  const text = await response.text();
  expect(response.status, `GET /api/v1/csrf body: ${text}`).toBe(200);
  const token = dataRecord(parseJson(text)).csrf_token;
  expect(typeof token, "GET /api/v1/csrf must return a csrf_token string").toBe("string");
  const cookie = requireSetCookie(response, CSRF_COOKIE, "GET /api/v1/csrf (spawned)");
  return { token: token as string, cookie: `${CSRF_COOKIE}=${cookie.value}` };
}

async function postJson(
  url: string,
  init: { cookie: string; csrfToken: string; json: unknown },
): Promise<CapturedResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: init.cookie,
      "x-csrf-token": init.csrfToken,
    },
    body: JSON.stringify(init.json),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: parseJson(text),
    sessionCookieValue: findSetCookie(response, SESSION_COOKIE)?.value ?? null,
  };
}

async function passwordLogin(
  baseUrl: string,
  email: string,
  password: string,
): Promise<CapturedResponse> {
  const csrf = await fetchSpawnedCsrf(baseUrl);
  return postJson(`${baseUrl}/api/v1/auth/login`, {
    cookie: csrf.cookie,
    csrfToken: csrf.token,
    json: { email, password },
  });
}

async function fetchMe(
  baseUrl: string,
  sessionCookieValue: string,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}/api/v1/me`, {
    headers: { cookie: `${SESSION_COOKIE}=${sessionCookieValue}` },
  });
  const text = await response.text();
  return { status: response.status, body: parseJson(text) };
}

async function demoLoginAttempt(baseUrl: string, accountKey: string): Promise<CapturedResponse> {
  const csrf = await fetchSpawnedCsrf(baseUrl);
  return postJson(`${baseUrl}/api/v1/demo/login/${accountKey}`, {
    cookie: csrf.cookie,
    csrfToken: csrf.token,
    json: {},
  });
}

type DbSnapshot = {
  usersTotal: number;
  listingsTotal: number;
  categoriesTotal: number;
  emails: string[];
  users: UserRow[];
  kycSubmissions: { id: string; userId: string; status: string }[];
};

function readDbSnapshot(dbPath: string): DbSnapshot {
  const client: DbClient = openDatabase(dbPath);
  try {
    const userRows = client.db.select().from(users).all();
    const submissions = client.db.select().from(kycSubmissions).all();
    return {
      usersTotal: userRows.length,
      listingsTotal: countRows(client, "listings"),
      categoriesTotal: countRows(client, "categories"),
      emails: userRows.map((user) => user.email).sort(),
      users: userRows,
      kycSubmissions: submissions.map((submission) => ({
        id: submission.id,
        userId: submission.userId,
        status: submission.status,
      })),
    };
  } finally {
    closeDatabase(client);
  }
}

function userByEmail(snapshot: DbSnapshot, email: string): UserRow | undefined {
  return snapshot.users.find((user) => user.email === email);
}

describe("HF-01 first-run demo bootstrap on server startup", () => {
  it(
    "seeds 9 demo users, 20 listings and 8 categories on a fresh DB (DEMO_MODE unset) and the seeded admin can password-login",
    async () => {
      const { dbPath, uploadDir } = makeWorkspace("souk-hf01-fresh-");

      let login: CapturedResponse | undefined;
      let me: { status: number; body: unknown } | undefined;

      await withSpawnedServer({ dbPath, uploadDir }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);

        // Strongest simple proof: the seeded admin password really works
        // through the real CSRF cookie flow, not only the one-click bypass.
        login = await passwordLogin(baseUrl, ADMIN_EMAIL, DEMO_PASSWORD);
        if (login.sessionCookieValue !== null) {
          me = await fetchMe(baseUrl, login.sessionCookieValue);
        }
      });

      const snapshot = readDbSnapshot(dbPath);
      expect(snapshot.usersTotal, "fresh DEMO_MODE-unset startup must seed 9 demo users").toBe(9);
      expect(snapshot.emails, "seeded demo emails").toEqual([...DEMO_EMAILS_SORTED]);
      expect(snapshot.listingsTotal, "fresh startup must seed 20 listings").toBe(20);
      expect(snapshot.categoriesTotal, "fresh startup must seed 8 categories").toBe(8);

      const admin = userByEmail(snapshot, ADMIN_EMAIL);
      expect(admin, "admin@souk.ma must exist after fresh startup").toBeDefined();
      expect(admin?.role).toBe("ADMIN");
      expect(admin?.status).toBe("ACTIVE");
      expect(admin?.emailVerifiedAt).not.toBeNull();
      expect(admin?.kycStatus).toBe("APPROVED");

      expect(login, "admin password login must have been attempted").toBeDefined();
      expect(login?.status, `admin password login body: ${JSON.stringify(login?.body)}`).toBe(200);
      const loginData = dataRecord(login?.body);
      expect(loginData.email).toBe(ADMIN_EMAIL);
      expect(loginData.role).toBe("admin");
      expect(loginData.email_verified).toBe(true);
      expect(loginData.kyc_status).toBe("approved");
      expect(loginData.id).toBe(admin?.id);
      expect(
        login?.sessionCookieValue,
        "admin password login must set a souk_session cookie",
      ).not.toBeNull();

      expect(me, "GET /api/v1/me with the admin session must have been attempted").toBeDefined();
      expect(me?.status, `GET /api/v1/me body: ${JSON.stringify(me?.body)}`).toBe(200);
      const meData = dataRecord(me?.body);
      expect(meData.id).toBe(admin?.id);
      expect(meData.email).toBe(ADMIN_EMAIL);
      expect(meData.role).toBe("admin");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "seeds the demo dataset without wiping a pre-existing PENDING-KYC user (categories pre-seeded, no admin)",
    async () => {
      const { dbPath, uploadDir } = makeWorkspace("souk-hf01-preexisting-");

      const fixedNow = 1_760_000_000_000;
      const preexistingEmail = "preexisting@example.com";
      let before: {
        id: string;
        email: string;
        name: string;
        role: string;
        status: string;
        kycStatus: string;
        passwordHash: string;
        emailVerifiedAt: number | null;
      };
      let preexistingId: string;
      let preexistingSubmissionId: string;

      // Precondition only: a real migrated DB with categories seeded and one
      // unrelated registered user whose KYC is PENDING. Written through the
      // trusted factory helpers, then the writer connection is closed before
      // the spawned server opens the same file.
      const setupClient: DbClient = openDatabase(dbPath);
      try {
        migrateDatabase(setupClient);
        seedDatabase(setupClient);
        const created = createUser(setupClient, {
          id: "hf01_preexisting_user",
          email: preexistingEmail,
          name: "Utilisateur Préexistant",
          passwordHash: createCrypto().hashPassword("Preexisting123"),
          role: "USER",
          status: "ACTIVE",
          emailVerifiedAt: fixedNow,
          kycStatus: "PENDING",
          welcomeBonusGrantedAt: fixedNow,
          createdAt: fixedNow,
          updatedAt: fixedNow,
        });
        const submission = createKycSubmission(setupClient, {
          user: created,
          fullName: created.name,
          status: "PENDING",
          createdAt: fixedNow,
        });
        preexistingId = created.id;
        preexistingSubmissionId = submission.id;
        before = {
          id: created.id,
          email: created.email,
          name: created.name,
          role: created.role,
          status: created.status,
          kycStatus: created.kycStatus,
          passwordHash: created.passwordHash,
          emailVerifiedAt: created.emailVerifiedAt,
        };
        expect(countRows(setupClient, "users")).toBe(1);
        expect(countRows(setupClient, "categories")).toBe(8);
      } finally {
        closeDatabase(setupClient);
      }

      await withSpawnedServer({ dbPath, uploadDir, demoMode: "true" }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
      });

      const snapshot = readDbSnapshot(dbPath);
      expect(
        snapshot.usersTotal,
        "startup on a DB with 1 pre-existing user must add the 9 demo users, not wipe them",
      ).toBe(10);
      expect(snapshot.emails).toEqual([...DEMO_EMAILS_SORTED, preexistingEmail].sort());
      expect(snapshot.listingsTotal, "startup must seed the 20 demo listings").toBe(20);
      expect(snapshot.categoriesTotal, "startup must not duplicate the 8 categories").toBe(8);

      const surviving = snapshot.users.find((user) => user.id === preexistingId);
      expect(surviving, "pre-existing user must survive startup seeding").toBeDefined();
      expect(
        surviving === undefined
          ? undefined
          : {
              id: surviving.id,
              email: surviving.email,
              name: surviving.name,
              role: surviving.role,
              status: surviving.status,
              kycStatus: surviving.kycStatus,
              passwordHash: surviving.passwordHash,
              emailVerifiedAt: surviving.emailVerifiedAt,
            },
        "pre-existing user row must be unchanged by startup seeding",
      ).toEqual(before);
      expect(surviving?.kycStatus).toBe("PENDING");

      const survivingSubmission = snapshot.kycSubmissions.find(
        (submission) => submission.id === preexistingSubmissionId,
      );
      expect(
        survivingSubmission,
        "pre-existing PENDING KYC submission must survive startup seeding",
      ).toBeDefined();
      expect(survivingSubmission?.userId).toBe(preexistingId);
      expect(survivingSubmission?.status).toBe("PENDING");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "restart on the same DB starts cleanly and never reseeds or duplicates rows",
    async () => {
      const { dbPath, uploadDir } = makeWorkspace("souk-hf01-restart-");

      await withSpawnedServer({ dbPath, uploadDir }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
      });
      const first = readDbSnapshot(dbPath);
      expect(first.usersTotal, "first startup must seed 9 demo users").toBe(9);
      expect(first.listingsTotal, "first startup must seed 20 listings").toBe(20);
      expect(first.categoriesTotal, "first startup must seed 8 categories").toBe(8);

      await withSpawnedServer({ dbPath, uploadDir }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
      });
      const second = readDbSnapshot(dbPath);
      expect(second.usersTotal, "restart must not duplicate demo users").toBe(first.usersTotal);
      expect(second.listingsTotal, "restart must not duplicate demo listings").toBe(
        first.listingsTotal,
      );
      expect(second.categoriesTotal, "restart must not duplicate categories").toBe(
        first.categoriesTotal,
      );
      expect(second.emails, "restart must keep exactly the same user emails").toEqual(first.emails);
      expect(second.usersTotal).toBe(9);
      expect(second.listingsTotal).toBe(20);
      expect(second.categoriesTotal).toBe(8);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "with DEMO_MODE=false on a fresh DB, healthy startup seeds zero demo users and one-click demo login returns 404 DEMO_DISABLED",
    async () => {
      const { dbPath, uploadDir } = makeWorkspace("souk-hf01-demo-off-");

      let demoLogin: CapturedResponse | undefined;

      await withSpawnedServer({ dbPath, uploadDir, demoMode: "false" }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
        demoLogin = await demoLoginAttempt(baseUrl, "admin");
      });

      const snapshot = readDbSnapshot(dbPath);
      expect(snapshot.usersTotal, "DEMO_MODE=false fresh startup must seed no users at all").toBe(
        0,
      );
      expect(
        snapshot.emails.filter((email) => email.endsWith("@souk.ma")),
        "DEMO_MODE=false must seed no demo accounts",
      ).toEqual([]);
      expect(
        userByEmail(snapshot, ADMIN_EMAIL),
        "admin@souk.ma must be absent when DEMO_MODE=false",
      ).toBeUndefined();

      expect(demoLogin, "one-click demo login must have been attempted").toBeDefined();
      expect(
        demoLogin?.status,
        `one-click demo login with DEMO_MODE=false body: ${JSON.stringify(demoLogin?.body)}`,
      ).toBe(404);
      expect(errorCode(demoLogin?.body)).toBe("DEMO_DISABLED");
      expect(
        demoLogin?.sessionCookieValue,
        "one-click demo login with DEMO_MODE=false must not create a session",
      ).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "counts a suspended demo admin as seeded: restart is healthy, never reseeds or unsuspends",
    async () => {
      const { dbPath, uploadDir } = makeWorkspace("souk-hf01-suspended-admin-");

      await withSpawnedServer({ dbPath, uploadDir }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
      });
      const seeded = readDbSnapshot(dbPath);
      const seededAdmin = userByEmail(seeded, ADMIN_EMAIL);
      expect(seededAdmin, "demo admin must exist after first startup").toBeDefined();
      expect(seededAdmin?.status).toBe("ACTIVE");

      // Precondition only: suspend the seeded admin directly, then close the
      // writer before the spawned server reopens the same file. The behavior
      // under test is the startup guard, not the suspend transition itself
      // (covered by the admin suspend suite).
      const flipClient: DbClient = openDatabase(dbPath);
      try {
        flipClient.sqlite
          .prepare("UPDATE users SET status = ? WHERE email = ?")
          .run("SUSPENDED", ADMIN_EMAIL);
        expect(countRows(flipClient, "users")).toBe(9);
      } finally {
        closeDatabase(flipClient);
      }

      await withSpawnedServer({ dbPath, uploadDir }, async ({ baseUrl }) => {
        await expectHealthy(baseUrl);
      });

      const restarted = readDbSnapshot(dbPath);
      expect(restarted.usersTotal, "restart with a suspended demo admin must not reseed").toBe(9);
      expect(restarted.listingsTotal).toBe(20);
      expect(restarted.categoriesTotal).toBe(8);
      expect(restarted.emails, "restart must keep exactly the same user emails").toEqual(
        seeded.emails,
      );
      const restartedAdmin = userByEmail(restarted, ADMIN_EMAIL);
      expect(restartedAdmin, "the suspended demo admin must still exist").toBeDefined();
      expect(restartedAdmin?.id).toBe(seededAdmin?.id);
      expect(
        restartedAdmin?.status,
        "startup seeding must never silently unsuspend the demo admin",
      ).toBe("SUSPENDED");
    },
    TEST_TIMEOUT_MS,
  );
});
