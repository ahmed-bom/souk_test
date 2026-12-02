import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, type Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Config, loadConfig } from "../../src/config.js";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { LedgerRepo } from "../../src/db/repositories/ledger.repo.js";
import { fromMinor } from "../../src/domain/money.js";
import {
  type AppServices,
  ClockService,
  ConfigService,
  CryptoService,
  createAppLayer,
  DatabaseService,
  EmailService,
  FilesService,
  LoggerService,
  RateLimiterService,
  runApp,
} from "../../src/services/layers.js";

// M1-08 fixed contract (manager-defined):
// - createAppLayer({ config, client, realNow? }) builds the live Config, Database, Clock,
//   Crypto, Email, Files, RateLimiter, Logger, and LedgerRepo services with no ambient
//   requirements.
// - Config and Database expose the exact supplied values.
// - realNow drives ClockService.now(); the default is Date.now. Clock offsets are stored in
//   app_settings and reset/advance behave like createClock.
// - Crypto returns URL-safe tokens, sha256 hex digests, timing-safe comparisons, and UUIDs.
// - Email writes one email_outbox row and returns its id; tokenLink is null when absent.
// - Files save/read/remove under config.uploadDir and reject traversal and absolute paths.
// - RateLimiter allows limit requests per key/window, denies the next, and reset clears state.
// - Logger methods are callable and do not throw.
// - LedgerRepo posts a balanced transaction and reads the resulting balances back.
//
// Tests use a real temporary SQLite file, the real migrations, and a temporary upload root.
// No repository data/, no mocked domain, service, or database.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryDataDir = path.resolve(repoRoot, "data");
const CLOCK_OFFSET_KEY = "demo_clock_offset_ms";
const USER_ID = "user-layers-1";

const USER_MAD = {
  ownerType: "USER",
  ownerId: USER_ID,
  kind: "USER_MAD",
  currency: "MAD",
} as const;

const SYSTEM_MAD = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
} as const;

let testDir: string;
let uploadDir: string;
let outsideFile: string;
let client: DbClient;
let config: Config;

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function readClockOffset(): number | null {
  const row = client.sqlite
    .prepare("SELECT value_json FROM app_settings WHERE key = ?")
    .get(CLOCK_OFFSET_KEY) as { value_json: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value_json) as number);
}

function didThrow(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), "souk-layers-"));
  uploadDir = path.join(testDir, "uploads");
  outsideFile = path.join(testDir, "outside-secret.bin");
  mkdirSync(uploadDir, { recursive: true });
  writeFileSync(outsideFile, new Uint8Array([9, 9, 9]));

  const databaseFile = path.join(testDir, "souk.db");
  client = openDatabase(databaseFile);
  migrateDatabase(client);

  const resolvedDb = path.resolve(client.path);
  expect(isInside(tmpdir(), resolvedDb), `${resolvedDb} must be under the temp dir`).toBe(true);
  expect(isInside(repositoryDataDir, resolvedDb), `${resolvedDb} must not be in data/`).toBe(false);
  expect(isInside(tmpdir(), path.resolve(uploadDir))).toBe(true);
  expect(isInside(repositoryDataDir, path.resolve(uploadDir))).toBe(false);

  config = loadConfig({
    NODE_ENV: "test",
    BASE_URL: "http://localhost:3000",
    DATABASE_PATH: client.path,
    UPLOAD_DIR: uploadDir,
    LOG_LEVEL: "error",
  });
});

afterEach(() => {
  closeDatabase(client);
  rmSync(testDir, { recursive: true, force: true });
  expect(existsSync(testDir)).toBe(false);
});

describe("service tags", () => {
  it("uses the contract service identifiers", () => {
    expect(ConfigService.key).toBe("souk/ConfigService");
    expect(DatabaseService.key).toBe("souk/DatabaseService");
    expect(ClockService.key).toBe("souk/ClockService");
    expect(CryptoService.key).toBe("souk/CryptoService");
    expect(EmailService.key).toBe("souk/EmailService");
    expect(FilesService.key).toBe("souk/FileService");
    expect(RateLimiterService.key).toBe("souk/RateLimiterService");
    expect(LoggerService.key).toBe("souk/LoggerService");
    expect(LedgerRepo.key).toBe("souk/LedgerRepo");
  });
});

describe("createAppLayer", () => {
  it("provides every live service with the supplied config, database, and clock", async () => {
    const baseNow = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
    let realNow = baseNow;

    const layer: Layer.Layer<AppServices> = createAppLayer({
      config,
      client,
      realNow: () => realNow,
    });

    const program = Effect.gen(function* () {
      const configService = yield* ConfigService;
      const databaseService = yield* DatabaseService;
      const clock = yield* ClockService;
      const crypto = yield* CryptoService;
      const email = yield* EmailService;
      const files = yield* FilesService;
      const rateLimiter = yield* RateLimiterService;
      const logger = yield* LoggerService;
      const ledger = yield* LedgerRepo;

      const configIsSameObject = configService === config;
      const databaseIsSameObject = databaseService === client;
      const databaseIsOpen = databaseService.sqlite.open;

      const clockStart = clock.now();

      clock.setOffsetMs(60_000);
      const offsetAfterSet = readClockOffset();
      const clockAfterSet = clock.now();

      clock.advance(30_000);
      const offsetAfterAdvance = readClockOffset();
      const clockAfterAdvance = clock.now();

      clock.reset();
      const offsetAfterReset = readClockOffset();
      const clockAfterReset = clock.now();

      realNow += 5_000;
      const clockAfterRealNowChange = clock.now();

      const defaultToken = crypto.randomToken();
      const secondToken = crypto.randomToken();
      const explicitBytesToken = crypto.randomToken(8);
      const digestAbc = crypto.sha256Hex("abc");
      const digestEmpty = crypto.sha256Hex("");
      const timingEqual = crypto.timingSafeEqual("secret-value", "secret-value");
      const timingDifferent = crypto.timingSafeEqual("secret-value", "secret-valuf");
      const timingDifferentLength = crypto.timingSafeEqual("short", "longer");
      const firstUuid = crypto.randomUuid();
      const secondUuid = crypto.randomUuid();
      const rateKey = `layers:${crypto.randomUuid()}`;
      const resetKey = `layers:${crypto.randomUuid()}`;

      const emailWithLinkId = email.send({
        to: "buyer@example.test",
        subject: "Vérifiez votre adresse",
        body: "Cliquez sur le lien de vérification.",
        tokenLink: "http://localhost:3000/verify?token=abc",
      });
      const emailWithoutLinkId = email.send({
        to: "seller@example.test",
        subject: "Bienvenue sur Souk",
        body: "Bienvenue sur Souk.",
      });

      const relativePath = "kyc/identity.bin";
      const fileBytes = new Uint8Array([0, 1, 2, 3, 254, 255]);
      const savedPath = files.save(relativePath, fileBytes);
      const absolutePath = files.absolutePath(relativePath);
      const readBytes = files.read(relativePath);
      const existsAfterSave = existsSync(absolutePath);
      const parentExists = existsSync(path.dirname(absolutePath));
      const traversalRejections = {
        saveParent: didThrow(() => files.save("../escape.bin", fileBytes)),
        readParent: didThrow(() => files.read("../outside-secret.bin")),
        absolutePathParent: didThrow(() => files.absolutePath("../outside-secret.bin")),
        saveNestedParent: didThrow(() => files.save("kyc/../../escape.bin", fileBytes)),
        saveAbsolute: didThrow(() => files.save(outsideFile, fileBytes)),
        readAbsolute: didThrow(() => files.read(outsideFile)),
        absolutePathAbsolute: didThrow(() => files.absolutePath(outsideFile)),
      };
      files.remove(relativePath);
      const existsAfterRemove = existsSync(absolutePath);

      const rateAttempts = [0, 1, 2, 3].map(() => rateLimiter.check(rateKey, 3, 60_000));
      rateLimiter.reset();
      const rateAfterReset = rateLimiter.check(rateKey, 3, 60_000);

      rateLimiter.check(resetKey, 1, 60_000);
      const resetKeyBeforeReset = rateLimiter.check(resetKey, 1, 60_000);
      rateLimiter.reset(resetKey);
      const resetKeyAfterReset = rateLimiter.check(resetKey, 1, 60_000);

      let loggerThrew = false;
      try {
        logger.debug("layers debug message", { scope: "layers" });
        logger.info("layers info message");
        logger.warn("layers warn message", { code: "TEST" });
        logger.error("layers error message", { code: "INTERNAL_ERROR" });
      } catch {
        loggerThrew = true;
      }

      const ledgerTransactionId = ledger.post({
        type: "DEMO_TOPUP_MAD",
        referenceType: "test",
        referenceId: "layers-topup-1",
        description: "Recharge de test",
        lines: [
          { account: USER_MAD, amount: fromMinor(10_000) },
          { account: SYSTEM_MAD, amount: -fromMinor(10_000) },
        ],
      });
      const balances = ledger.getBalancesForUser(USER_ID);
      const systemAccount = ledger.getAccount(SYSTEM_MAD);
      const systemBalance = ledger.getBalance(SYSTEM_MAD);

      return {
        configIsSameObject,
        configUploadDir: configService.uploadDir,
        databaseIsSameObject,
        databasePath: databaseService.path,
        databaseIsOpen,
        clock: {
          start: clockStart,
          afterSet: clockAfterSet,
          offsetAfterSet,
          afterAdvance: clockAfterAdvance,
          offsetAfterAdvance,
          afterReset: clockAfterReset,
          offsetAfterReset,
          afterRealNowChange: clockAfterRealNowChange,
        },
        crypto: {
          defaultToken,
          secondToken,
          explicitBytesToken,
          digestAbc,
          digestEmpty,
          timingEqual,
          timingDifferent,
          timingDifferentLength,
          firstUuid,
          secondUuid,
        },
        emails: { emailWithLinkId, emailWithoutLinkId },
        files: {
          relativePath,
          savedPath,
          absolutePath,
          fileBytes: Array.from(fileBytes),
          readBytes: Array.from(readBytes),
          existsAfterSave,
          parentExists,
          existsAfterRemove,
          traversalRejections,
        },
        rateLimit: {
          attempts: rateAttempts,
          afterReset: rateAfterReset,
          resetKeyBeforeReset,
          resetKeyAfterReset,
        },
        loggerThrew,
        ledger: {
          transactionId: ledgerTransactionId,
          balances,
          systemAccount,
          systemBalance,
        },
      };
    });

    const observed = await Effect.runPromise(Effect.provide(program, layer));

    expect(observed.configIsSameObject).toBe(true);
    expect(observed.configUploadDir).toBe(uploadDir);
    expect(observed.databaseIsSameObject).toBe(true);
    expect(observed.databasePath).toBe(client.path);
    expect(observed.databaseIsOpen).toBe(true);

    expect(observed.clock.start).toBe(baseNow);
    expect(observed.clock.afterSet).toBe(baseNow + 60_000);
    expect(observed.clock.offsetAfterSet).toBe(60_000);
    expect(observed.clock.afterAdvance).toBe(baseNow + 90_000);
    expect(observed.clock.offsetAfterAdvance).toBe(90_000);
    expect(observed.clock.afterReset).toBe(baseNow);
    expect(observed.clock.offsetAfterReset).toBe(0);
    expect(observed.clock.afterRealNowChange).toBe(baseNow + 5_000);

    expect(observed.crypto.defaultToken).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(observed.crypto.defaultToken.length).toBeGreaterThan(0);
    expect(observed.crypto.secondToken).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(observed.crypto.secondToken).not.toBe(observed.crypto.defaultToken);
    expect(observed.crypto.explicitBytesToken).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(observed.crypto.explicitBytesToken).not.toBe(observed.crypto.defaultToken);
    expect(observed.crypto.explicitBytesToken).not.toBe(observed.crypto.secondToken);
    expect(observed.crypto.digestAbc).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(observed.crypto.digestEmpty).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(observed.crypto.timingEqual).toBe(true);
    expect(observed.crypto.timingDifferent).toBe(false);
    expect(observed.crypto.timingDifferentLength).toBe(false);
    expect(observed.crypto.firstUuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(observed.crypto.secondUuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(observed.crypto.secondUuid).not.toBe(observed.crypto.firstUuid);

    const emailRows = client.sqlite
      .prepare("SELECT id, to_email, subject, body, token_link FROM email_outbox ORDER BY rowid")
      .all() as Array<{
      id: string;
      to_email: string;
      subject: string;
      body: string;
      token_link: string | null;
    }>;
    expect(emailRows).toHaveLength(2);
    expect(emailRows[0]).toEqual({
      id: observed.emails.emailWithLinkId,
      to_email: "buyer@example.test",
      subject: "Vérifiez votre adresse",
      body: "Cliquez sur le lien de vérification.",
      token_link: "http://localhost:3000/verify?token=abc",
    });
    expect(emailRows[1]).toEqual({
      id: observed.emails.emailWithoutLinkId,
      to_email: "seller@example.test",
      subject: "Bienvenue sur Souk",
      body: "Bienvenue sur Souk.",
      token_link: null,
    });
    expect(observed.emails.emailWithLinkId).not.toBe(observed.emails.emailWithoutLinkId);

    expect(observed.files.savedPath).toBe(observed.files.relativePath);
    expect(observed.files.existsAfterSave).toBe(true);
    expect(observed.files.parentExists).toBe(true);
    expect(path.isAbsolute(observed.files.absolutePath)).toBe(true);
    expect(path.relative(path.resolve(uploadDir), path.resolve(observed.files.absolutePath))).toBe(
      path.join("kyc", "identity.bin"),
    );
    expect(observed.files.readBytes).toEqual(observed.files.fileBytes);
    expect(observed.files.existsAfterRemove).toBe(false);
    expect(observed.files.traversalRejections).toEqual({
      saveParent: true,
      readParent: true,
      absolutePathParent: true,
      saveNestedParent: true,
      saveAbsolute: true,
      readAbsolute: true,
      absolutePathAbsolute: true,
    });
    expect(existsSync(path.join(testDir, "escape.bin"))).toBe(false);
    expect(Array.from(readFileSync(outsideFile))).toEqual([9, 9, 9]);

    expect(observed.rateLimit.attempts.map((attempt) => attempt.allowed)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(observed.rateLimit.attempts.map((attempt) => attempt.remaining)).toEqual([2, 1, 0, 0]);
    expect(observed.rateLimit.attempts[3]?.retryAfterMs).toBeGreaterThan(0);
    expect(observed.rateLimit.attempts[3]?.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(observed.rateLimit.afterReset.allowed).toBe(true);
    expect(observed.rateLimit.resetKeyBeforeReset.allowed).toBe(false);
    expect(observed.rateLimit.resetKeyAfterReset.allowed).toBe(true);

    expect(observed.loggerThrew).toBe(false);

    expect(observed.ledger.balances).toEqual({ mad: 10_000, amAvailable: 0, amHeld: 0 });
    expect(observed.ledger.systemAccount).toMatchObject({
      ownerType: "SYSTEM",
      ownerId: "SYSTEM",
      kind: "SYSTEM_MAD",
      currency: "MAD",
    });
    expect(observed.ledger.systemBalance).toBe(-10_000);

    const transaction = client.sqlite
      .prepare(
        "SELECT id, type, reference_type, reference_id, description FROM ledger_transactions WHERE id = ?",
      )
      .get(observed.ledger.transactionId) as
      | {
          id: string;
          type: string;
          reference_type: string;
          reference_id: string;
          description: string | null;
        }
      | undefined;
    expect(transaction).toEqual({
      id: observed.ledger.transactionId,
      type: "DEMO_TOPUP_MAD",
      reference_type: "test",
      reference_id: "layers-topup-1",
      description: "Recharge de test",
    });

    const entries = client.sqlite
      .prepare("SELECT amount FROM ledger_entries WHERE transaction_id = ?")
      .all(observed.ledger.transactionId) as Array<{ amount: number }>;
    expect(entries).toHaveLength(2);
    expect(entries.reduce((sum, entry) => sum + entry.amount, 0)).toBe(0);
  });

  it("defaults ClockService to Date.now when realNow is omitted", async () => {
    const layer = createAppLayer({ config, client });
    const program = Effect.gen(function* () {
      const clock = yield* ClockService;
      const before = Date.now();
      const now = clock.now();
      const after = Date.now();
      return { before, now, after };
    });

    const observed = await Effect.runPromise(Effect.provide(program, layer));

    expect(observed.now).toBeGreaterThanOrEqual(observed.before);
    expect(observed.now).toBeLessThanOrEqual(observed.after);
  });
});

describe("runApp", () => {
  it("runs an AppServices program with the supplied dependencies", async () => {
    const fixedNow = Date.UTC(2026, 1, 1, 0, 0, 0, 0);
    const result = await runApp(
      Effect.gen(function* () {
        const clock = yield* ClockService;
        return clock.now();
      }),
      { config, client, realNow: () => fixedNow },
    );

    expect(result).toBe(fixedNow);
  });
});
