import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import { emailTokens, ledgerEntries, users } from "../../src/db/schema.js";
import { AppError, type ErrorCode } from "../../src/domain/errors.js";
import { am } from "../../src/domain/money.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type Crypto, createCrypto } from "../../src/lib/crypto.js";
import {
  type AuthService,
  createAuthService,
  type RegisterInput,
} from "../../src/services/auth.service.js";
import {
  createEmailTokenService,
  type EmailTokenService,
} from "../../src/services/email-token.service.js";
import {
  countRows,
  createTestConfig,
  createTestDb,
  createUnverifiedUser,
  createUser,
  type EmailOutboxRow,
  getBalances,
  getOutbox,
  type TestDb,
  type UserRow,
} from "../helpers/index.js";

// M2-05 fixed contract (manager-defined):
// - issueVerification creates a 32-byte random token, stores only its SHA-256 hash with an
//   EMAIL_VERIFICATION type and a 24-hour expiry, queues a French outbox email, and returns
//   the plaintext token, its /verifier link, and the outbox id. Unknown users throw NOT_FOUND;
//   already verified users get null and nothing is written.
// - verifyEmail hashes the token and atomically marks it used while calling
//   auth.markEmailVerified, which grants the 1,000 MAD welcome bonus exactly once. Unknown,
//   wrong-type, used, and expired (expires_at <= now) tokens throw VALIDATION_ERROR and grant
//   nothing.
// - requestPasswordReset normalizes the email, always returns void, never exposes the token,
//   and for an existing user creates a one-hour PASSWORD_RESET token plus a French outbox email
//   with a /reinitialiser link. Unknown emails write nothing.
// - resetPassword validates the new password (8-200 characters, at least one letter and one
//   digit) before touching the token, then atomically consumes the token, stores the new scrypt
//   hash, updates timestamps, and revokes every session. Invalid, wrong-type, used, and expired
//   tokens throw VALIDATION_ERROR. A rejected password must not consume the token.
// - Outbox copy is French and never contains passwords, password hashes, session tokens, or
//   reset tokens. Reset links exist only in the admin-only outbox.
// - Timestamps are integer epoch milliseconds and email_tokens never contains plaintext tokens.
//
// Tests use a real temporary SQLite database, real migrations, real auth/clock/crypto/ledger,
// and the real outbox table. No mocks, no repository data/.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const REAL_NOW = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
const OLD_PASSWORD = "OldPass123";
const NEW_PASSWORD = "NewPass456";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

type Harness = {
  db: TestDb;
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  auth: AuthService;
  service: EmailTokenService;
  setNow(epochMs: number): void;
};

function createHarness(): Harness {
  const db = createTestDb();

  try {
    const uploadDir = path.join(db.dir, "uploads");
    const config = createTestConfig(db.dbPath, uploadDir);
    let now = REAL_NOW;
    const clock = createClock(db.client, () => now);
    const crypto = createCrypto();
    const auth = createAuthService({ client: db.client, crypto, clock, config });
    const service = createEmailTokenService({
      client: db.client,
      crypto,
      clock,
      config,
      auth,
    });

    return {
      db,
      client: db.client,
      config,
      clock,
      crypto,
      auth,
      service,
      setNow(epochMs) {
        if (!Number.isSafeInteger(epochMs)) {
          throw new RangeError("epochMs must be a safe integer");
        }
        now = epochMs;
      },
    };
  } catch (error) {
    db.cleanup();
    throw error;
  }
}

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.db.cleanup();
});

function register(h: Harness, overrides: Partial<RegisterInput> = {}) {
  return h.auth.register({
    name: "Karim Haddad",
    email: "karim@example.com",
    password: OLD_PASSWORD,
    ...overrides,
  });
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the callback to throw");
}

function expectAppError(run: () => unknown, code: ErrorCode): AppError {
  const error = captureError(run);
  expect(error).toBeInstanceOf(AppError);
  if (!(error instanceof AppError)) {
    throw new Error("Expected an AppError");
  }
  expect(error.code).toBe(code);
  expect(error.message.length).toBeGreaterThan(0);
  if (code === "VALIDATION_ERROR") {
    expect(error.message).toMatch(
      /jeton|lien|v[ée]rif|invalide|expir|mot de passe|demande|donn[ée]es/i,
    );
  }
  return error;
}

function getUser(h: Harness, userId: string): UserRow {
  const row = h.client.db.select().from(users).where(eq(users.id, userId)).get();
  if (row === undefined) {
    throw new Error(`Expected user ${userId} in the database`);
  }
  return row;
}

function getTokenRows(h: Harness) {
  return h.client.db.select().from(emailTokens).all();
}

function getSingleTokenRow(h: Harness) {
  const rows = getTokenRows(h);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) {
    throw new Error("Expected one email token row");
  }
  return row;
}

function getTokenRowsOfType(h: Harness, type: "EMAIL_VERIFICATION" | "PASSWORD_RESET") {
  return h.client.db.select().from(emailTokens).where(eq(emailTokens.type, type)).all();
}

function getSingleResetTokenRow(h: Harness) {
  const rows = getTokenRowsOfType(h, "PASSWORD_RESET");
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) {
    throw new Error("Expected one password reset token row");
  }
  return row;
}

function getTokenRowByToken(h: Harness, token: string) {
  const row = h.client.db
    .select()
    .from(emailTokens)
    .where(eq(emailTokens.tokenHash, h.crypto.hashToken(token)))
    .get();
  if (row === undefined) {
    throw new Error("Expected an email token row for the supplied token");
  }
  return row;
}

function requireFirst<T>(rows: readonly T[], label: string): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`Expected ${label}`);
  }
  return row;
}

function requireLast<T>(rows: readonly T[], label: string): T {
  const row = rows.at(-1);
  if (row === undefined) {
    throw new Error(`Expected ${label}`);
  }
  return row;
}

function issueVerification(h: Harness, userId: string) {
  const issued = h.service.issueVerification(userId);
  if (issued === null) {
    throw new Error(`Expected a verification token for ${userId}`);
  }
  return issued;
}

function latestResetMessage(h: Harness): EmailOutboxRow {
  const rows = getOutbox(h.client).filter(
    (row) => row.tokenLink?.startsWith(`${h.config.baseUrl}/reinitialiser?`) === true,
  );
  return requireLast(rows, "password reset outbox message");
}

function tokenFromLink(h: Harness, link: string | null, expectedPath: string): string {
  if (link === null || link === "") {
    throw new Error("Expected an email token link");
  }
  const url = new URL(link);
  expect(url.origin).toBe(h.config.baseUrl);
  expect(url.pathname).toBe(expectedPath);
  const token = url.searchParams.get("token");
  if (token === null || token === "") {
    throw new Error(`Expected a token in ${link}`);
  }
  return token;
}

function requestReset(h: Harness, email: string): { token: string; message: EmailOutboxRow } {
  const result = h.service.requestPasswordReset(email);
  expect(result).toBeUndefined();
  const message = latestResetMessage(h);
  const token = tokenFromLink(h, message.tokenLink, "/reinitialiser");
  return { token, message };
}

function expectFrenchVerificationCopy(message: EmailOutboxRow): void {
  expect(message.subject.trim().length).toBeGreaterThan(0);
  expect(message.body.trim().length).toBeGreaterThan(0);
  expect(`${message.subject}\n${message.body}`).toMatch(/v[ée]rifi/i);
}

function expectFrenchResetCopy(message: EmailOutboxRow): void {
  expect(message.subject.trim().length).toBeGreaterThan(0);
  expect(message.body.trim().length).toBeGreaterThan(0);
  expect(`${message.subject}\n${message.body}`).toMatch(/mot de passe|r[ée]initialis/i);
}

function expectWelcomeBonus(h: Harness, userId: string): void {
  expect(countRows(h.client, "ledger_transactions")).toBe(1);
  const entries = h.client.db.select().from(ledgerEntries).all();
  expect(entries).toHaveLength(2);
  expect(entries.reduce((total, entry) => total + entry.amount, 0)).toBe(0);
  expect(getBalances(h.client, userId).mad).toBe(am(1_000));
}

function dumpTablesExcept(client: DbClient, excluded: readonly string[]): string {
  const excludedNames = new Set(excluded);
  const tables = client.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;

  return JSON.stringify(
    tables
      .filter(({ name }) => !excludedNames.has(name))
      .map(({ name }) => ({
        table: name,
        rows: client.sqlite.prepare(`SELECT * FROM "${name}"`).all(),
      })),
  );
}

describe("issueVerification", () => {
  it("issues a 32-byte token, stores only its SHA-256 hash with a 24h expiry, and queues a French email", () => {
    const user = createUnverifiedUser(harness.client, { email: "karim@example.com" });
    const issuedAt = harness.clock.now();

    const issued = issueVerification(harness, user.id);

    expect(issued.token).toMatch(TOKEN_PATTERN);
    expect(Buffer.from(issued.token, "base64url")).toHaveLength(32);
    expect(issued.tokenLink).toBe(`${harness.config.baseUrl}/verifier?token=${issued.token}`);
    expect(issued.outboxId).toBeTypeOf("string");
    expect(issued.outboxId.length).toBeGreaterThan(0);

    const tokenRow = getSingleTokenRow(harness);
    expect(tokenRow.userId).toBe(user.id);
    expect(tokenRow.type).toBe("EMAIL_VERIFICATION");
    expect(tokenRow.tokenHash).toBe(harness.crypto.hashToken(issued.token));
    expect(tokenRow.tokenHash).toMatch(HASH_PATTERN);
    expect(tokenRow.tokenHash).not.toBe(issued.token);
    expect(tokenRow.tokenHash).not.toContain(issued.token);
    expect(tokenRow.expiresAt).toBe(issuedAt + DAY_MS);
    expect(Number.isSafeInteger(tokenRow.expiresAt)).toBe(true);
    expect(tokenRow.usedAt).toBeNull();

    const outbox = getOutbox(harness.client);
    expect(outbox).toHaveLength(1);
    const message = requireFirst(outbox, "one verification outbox message");
    expect(message.id).toBe(issued.outboxId);
    expect(message.toEmail).toBe(user.email);
    expect(message.tokenLink).toBe(issued.tokenLink);
    expectFrenchVerificationCopy(message);
    expect(tokenFromLink(harness, message.tokenLink, "/verifier")).toBe(issued.token);
  });

  it("throws NOT_FOUND for an unknown user without writing a token or email", () => {
    expectAppError(() => harness.service.issueVerification("missing-user"), "NOT_FOUND");

    expect(countRows(harness.client, "email_tokens")).toBe(0);
    expect(countRows(harness.client, "email_outbox")).toBe(0);
  });

  it("returns null for an already verified user without writing a token or email", () => {
    const user = createUser(harness.client, { email: "verified@example.com" });
    expect(user.emailVerifiedAt).not.toBeNull();

    expect(harness.service.issueVerification(user.id)).toBeNull();

    expect(countRows(harness.client, "email_tokens")).toBe(0);
    expect(countRows(harness.client, "email_outbox")).toBe(0);
  });
});

describe("verifyEmail", () => {
  it("verifies the user, grants the welcome bonus once, and marks the token used", () => {
    const user = createUnverifiedUser(harness.client, { email: "verify@example.com" });
    const issued = issueVerification(harness, user.id);
    const verifiedAt = harness.clock.now();

    const result = harness.service.verifyEmail(issued.token);

    expect(result).toEqual({ userId: user.id, granted: true });

    const verified = getUser(harness, user.id);
    expect(verified.emailVerifiedAt).toBe(verifiedAt);
    expect(verified.welcomeBonusGrantedAt).toBe(verifiedAt);

    const tokenRow = getSingleTokenRow(harness);
    expect(tokenRow.usedAt).toBe(verifiedAt);
    expect(tokenRow.expiresAt).toBe(verifiedAt + DAY_MS);
    expectWelcomeBonus(harness, user.id);
    expect(getBalances(harness.client, user.id).mad).toBe(am(1_000));
  });

  it("rejects a second use with VALIDATION_ERROR without granting a second bonus", () => {
    const user = createUnverifiedUser(harness.client, { email: "single-use@example.com" });
    const issued = issueVerification(harness, user.id);
    harness.service.verifyEmail(issued.token);

    const usedAt = getSingleTokenRow(harness).usedAt;
    expect(usedAt).not.toBeNull();

    expectAppError(() => harness.service.verifyEmail(issued.token), "VALIDATION_ERROR");

    expect(getSingleTokenRow(harness).usedAt).toBe(usedAt);
    expect(countRows(harness.client, "ledger_transactions")).toBe(1);
    expect(countRows(harness.client, "ledger_entries")).toBe(2);
    expect(getBalances(harness.client, user.id).mad).toBe(am(1_000));
    expect(getUser(harness, user.id).welcomeBonusGrantedAt).not.toBeNull();
  });

  it("rejects a token at and past the 24h expiry with VALIDATION_ERROR and grants nothing", () => {
    const user = createUnverifiedUser(harness.client, { email: "expired@example.com" });
    const issuedAt = harness.clock.now();
    const issued = issueVerification(harness, user.id);

    harness.setNow(issuedAt + DAY_MS);
    expectAppError(() => harness.service.verifyEmail(issued.token), "VALIDATION_ERROR");

    harness.setNow(issuedAt + DAY_MS + 1);
    expectAppError(() => harness.service.verifyEmail(issued.token), "VALIDATION_ERROR");

    const unchanged = getUser(harness, user.id);
    expect(unchanged.emailVerifiedAt).toBeNull();
    expect(unchanged.welcomeBonusGrantedAt).toBeNull();
    expect(getSingleTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);
  });

  it("rejects an unknown token and a PASSWORD_RESET token with VALIDATION_ERROR", () => {
    const user = createUnverifiedUser(harness.client, { email: "wrong-type@example.com" });

    expectAppError(
      () => harness.service.verifyEmail(harness.crypto.randomToken(32)),
      "VALIDATION_ERROR",
    );

    const reset = requestReset(harness, user.email);

    expectAppError(() => harness.service.verifyEmail(reset.token), "VALIDATION_ERROR");

    const unchanged = getUser(harness, user.id);
    expect(unchanged.emailVerifiedAt).toBeNull();
    expect(unchanged.welcomeBonusGrantedAt).toBeNull();
    expect(getSingleTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
  });

  it("never stores the plaintext verification token", () => {
    const user = createUnverifiedUser(harness.client, { email: "plaintext@example.com" });
    const issued = issueVerification(harness, user.id);

    const tokenRow = getSingleTokenRow(harness);
    expect(tokenRow.tokenHash).not.toBe(issued.token);
    expect(tokenRow.tokenHash).not.toContain(issued.token);
    expect(dumpTablesExcept(harness.client, ["email_outbox"])).not.toContain(issued.token);
  });
});

describe("requestPasswordReset", () => {
  it("creates a one-hour reset token for the normalized email, queues a French email, and returns undefined", () => {
    const user = register(harness, { email: "Case.User@Example.COM" });
    const requestedAt = harness.clock.now();

    const result = harness.service.requestPasswordReset("  CASE.USER@EXAMPLE.COM  ");

    expect(result).toBeUndefined();

    const tokenRow = getSingleResetTokenRow(harness);
    expect(tokenRow.userId).toBe(user.user.id);
    expect(tokenRow.type).toBe("PASSWORD_RESET");
    expect(tokenRow.tokenHash).toMatch(HASH_PATTERN);
    expect(tokenRow.expiresAt).toBe(requestedAt + HOUR_MS);
    expect(Number.isSafeInteger(tokenRow.expiresAt)).toBe(true);
    expect(tokenRow.usedAt).toBeNull();

    const message = latestResetMessage(harness);
    expect(message.toEmail).toBe("case.user@example.com");
    expect(message.tokenLink).toBeTypeOf("string");
    expectFrenchResetCopy(message);
    expect(tokenRow.tokenHash).toBe(
      harness.crypto.hashToken(tokenFromLink(harness, message.tokenLink, "/reinitialiser")),
    );
    expect(message.tokenLink?.startsWith(`${harness.config.baseUrl}/reinitialiser?token=`)).toBe(
      true,
    );
  });

  it("returns undefined for an unknown email without writing a token or email", () => {
    const result = harness.service.requestPasswordReset("ghost@example.com");

    expect(result).toBeUndefined();
    expect(countRows(harness.client, "email_tokens")).toBe(0);
    expect(countRows(harness.client, "email_outbox")).toBe(0);
  });
});

describe("resetPassword", () => {
  it("changes the password, revokes every session, updates timestamps, and consumes the token", () => {
    const session = register(harness, { email: "reset@example.com" });
    const secondSession = harness.auth.login({
      email: "reset@example.com",
      password: OLD_PASSWORD,
    });
    const oldUser = getUser(harness, session.user.id);
    const resetRequestedAt = harness.clock.now();
    const reset = requestReset(harness, "reset@example.com");

    harness.setNow(resetRequestedAt + 10 * 60 * 1000);
    const resetAt = harness.clock.now();

    harness.service.resetPassword(reset.token, NEW_PASSWORD);

    const updated = getUser(harness, session.user.id);
    expect(updated.passwordHash).not.toBe(oldUser.passwordHash);
    expect(updated.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(updated.passwordHash).not.toContain(NEW_PASSWORD);
    expect(harness.crypto.verifyPassword(OLD_PASSWORD, updated.passwordHash)).toBe(false);
    expect(harness.crypto.verifyPassword(NEW_PASSWORD, updated.passwordHash)).toBe(true);
    expect(updated.updatedAt).toBe(resetAt);
    expect(updated.updatedAt).toBeGreaterThan(oldUser.updatedAt);

    const tokenRow = getSingleResetTokenRow(harness);
    expect(tokenRow.usedAt).toBe(resetAt);

    expect(countRows(harness.client, "sessions")).toBe(0);
    expect(harness.auth.loadSession(session.token)).toBeNull();
    expect(harness.auth.loadSession(secondSession.token)).toBeNull();

    expectAppError(
      () => harness.auth.login({ email: "reset@example.com", password: OLD_PASSWORD }),
      "UNAUTHENTICATED",
    );
    const newLogin = harness.auth.login({
      email: "reset@example.com",
      password: NEW_PASSWORD,
    });
    expect(newLogin.user.id).toBe(session.user.id);
  });

  it("rejects a reused reset token without changing the password", () => {
    const session = register(harness, { email: "reuse@example.com" });
    const reset = requestReset(harness, "reuse@example.com");
    harness.service.resetPassword(reset.token, NEW_PASSWORD);

    const usedAt = getSingleResetTokenRow(harness).usedAt;
    const hash = getUser(harness, session.user.id).passwordHash;

    expectAppError(
      () => harness.service.resetPassword(reset.token, "AnotherPass789"),
      "VALIDATION_ERROR",
    );

    const unchanged = getUser(harness, session.user.id);
    expect(unchanged.passwordHash).toBe(hash);
    expect(harness.crypto.verifyPassword(NEW_PASSWORD, unchanged.passwordHash)).toBe(true);
    expect(harness.crypto.verifyPassword("AnotherPass789", unchanged.passwordHash)).toBe(false);
    expect(getSingleResetTokenRow(harness).usedAt).toBe(usedAt);
  });

  it("rejects a token at and past the one-hour expiry with VALIDATION_ERROR", () => {
    const session = register(harness, { email: "expired-reset@example.com" });
    const requestedAt = harness.clock.now();
    const reset = requestReset(harness, "expired-reset@example.com");

    harness.setNow(requestedAt + HOUR_MS);
    expectAppError(
      () => harness.service.resetPassword(reset.token, NEW_PASSWORD),
      "VALIDATION_ERROR",
    );

    harness.setNow(requestedAt + HOUR_MS + 1);
    expectAppError(
      () => harness.service.resetPassword(reset.token, NEW_PASSWORD),
      "VALIDATION_ERROR",
    );

    const unchanged = getUser(harness, session.user.id);
    expect(harness.crypto.verifyPassword(OLD_PASSWORD, unchanged.passwordHash)).toBe(true);
    expect(harness.crypto.verifyPassword(NEW_PASSWORD, unchanged.passwordHash)).toBe(false);
    expect(getSingleResetTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(1);
  });

  it("rejects an EMAIL_VERIFICATION token with VALIDATION_ERROR without consuming it", () => {
    const session = register(harness, { email: "verification-token@example.com" });
    const verification = issueVerification(harness, session.user.id);
    const hash = getUser(harness, session.user.id).passwordHash;

    expectAppError(
      () => harness.service.resetPassword(verification.token, NEW_PASSWORD),
      "VALIDATION_ERROR",
    );

    const unchanged = getUser(harness, session.user.id);
    expect(unchanged.passwordHash).toBe(hash);
    expect(harness.crypto.verifyPassword(OLD_PASSWORD, unchanged.passwordHash)).toBe(true);
    expect(getTokenRowByToken(harness, verification.token).usedAt).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(1);
  });

  const INVALID_PASSWORDS = [
    { label: "a password shorter than eight characters", password: "Ab1" },
    { label: "a password longer than two hundred characters", password: `A1${"a".repeat(199)}` },
    { label: "a password without a letter", password: "123456789" },
    { label: "a password without a digit", password: "abcdefghi" },
  ];

  it.each(INVALID_PASSWORDS)("rejects $label without consuming the reset token", ({ password }) => {
    const session = register(harness, { email: "invalid-password@example.com" });
    const reset = requestReset(harness, "invalid-password@example.com");
    const hash = getUser(harness, session.user.id).passwordHash;

    expectAppError(() => harness.service.resetPassword(reset.token, password), "VALIDATION_ERROR");

    const unchanged = getUser(harness, session.user.id);
    expect(unchanged.passwordHash).toBe(hash);
    expect(harness.crypto.verifyPassword(OLD_PASSWORD, unchanged.passwordHash)).toBe(true);
    expect(getSingleResetTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(1);

    // The same token is still usable after the rejected password.
    harness.service.resetPassword(reset.token, NEW_PASSWORD);
    expect(
      harness.crypto.verifyPassword(NEW_PASSWORD, getUser(harness, session.user.id).passwordHash),
    ).toBe(true);
    expect(getSingleResetTokenRow(harness).usedAt).not.toBeNull();
  });

  it("only changes the user that owns the token", () => {
    const owner = register(harness, { email: "owner@example.com" });
    const other = register(harness, { email: "other@example.com" });
    const otherSession = harness.auth.login({
      email: "other@example.com",
      password: OLD_PASSWORD,
    });
    const otherHash = getUser(harness, other.user.id).passwordHash;
    const reset = requestReset(harness, "owner@example.com");
    expect(getSingleResetTokenRow(harness).userId).toBe(owner.user.id);

    harness.service.resetPassword(reset.token, NEW_PASSWORD);

    expect(harness.auth.loadSession(otherSession.token)?.user.id).toBe(other.user.id);
    expect(getUser(harness, other.user.id).passwordHash).toBe(otherHash);
    expect(harness.auth.login({ email: "other@example.com", password: OLD_PASSWORD }).user.id).toBe(
      other.user.id,
    );
    expectAppError(
      () => harness.auth.login({ email: "other@example.com", password: NEW_PASSWORD }),
      "UNAUTHENTICATED",
    );
    expectAppError(
      () => harness.auth.login({ email: "owner@example.com", password: OLD_PASSWORD }),
      "UNAUTHENTICATED",
    );
    expect(harness.auth.login({ email: "owner@example.com", password: NEW_PASSWORD }).user.id).toBe(
      owner.user.id,
    );
  });
});

describe("outbox privacy", () => {
  it("never includes passwords, password hashes, or session tokens, and keeps reset tokens out of every other table", () => {
    const password = "S3cret-Passw0rd!";
    const session = register(harness, { email: "privacy@example.com", password });
    const verification = issueVerification(harness, session.user.id);
    const reset = requestReset(harness, "privacy@example.com");
    const user = getUser(harness, session.user.id);

    const messages = getOutbox(harness.client);
    expect(messages.length).toBeGreaterThanOrEqual(2);

    for (const message of messages) {
      const text = `${message.subject}\n${message.body}\n${message.tokenLink ?? ""}`;
      expect(text).not.toContain(password);
      expect(text).not.toContain(user.passwordHash);
      expect(text).not.toContain(session.token);
      expect(text).not.toContain(session.csrfToken);
    }

    const resetLink = `${harness.config.baseUrl}/reinitialiser?token=${reset.token}`;
    const outsideOutbox = dumpTablesExcept(harness.client, ["email_outbox"]);
    expect(outsideOutbox).not.toContain(reset.token);
    expect(outsideOutbox).not.toContain(resetLink);
    expect(outsideOutbox).not.toContain(verification.token);

    const resetTokenRow = getTokenRowByToken(harness, reset.token);
    expect(resetTokenRow.type).toBe("PASSWORD_RESET");
    expect(resetTokenRow.tokenHash).toBe(harness.crypto.hashToken(reset.token));
    const verificationTokenRow = getTokenRowByToken(harness, verification.token);
    expect(verificationTokenRow.type).toBe("EMAIL_VERIFICATION");
    expect(verificationTokenRow.tokenHash).toBe(harness.crypto.hashToken(verification.token));
    for (const row of [resetTokenRow, verificationTokenRow]) {
      expect(row.tokenHash).toMatch(HASH_PATTERN);
      expect(row.tokenHash).not.toBe(reset.token);
      expect(row.tokenHash).not.toBe(verification.token);
    }
  });
});

describe("atomicity", () => {
  it("rolls back verification state and the bonus when the user update fails", () => {
    const user = createUnverifiedUser(harness.client, { email: "atomic-verify@example.com" });
    const issued = issueVerification(harness, user.id);

    harness.client.sqlite.exec(
      "CREATE TRIGGER fail_user_verification BEFORE UPDATE ON users " +
        "BEGIN SELECT RAISE(ABORT, 'forced user update failure'); END;",
    );

    expect(() => harness.service.verifyEmail(issued.token)).toThrow();

    const unchanged = getUser(harness, user.id);
    expect(unchanged.emailVerifiedAt).toBeNull();
    expect(unchanged.welcomeBonusGrantedAt).toBeNull();
    expect(getSingleTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);

    harness.client.sqlite.exec("DROP TRIGGER fail_user_verification");

    const result = harness.service.verifyEmail(issued.token);
    expect(result).toEqual({ userId: user.id, granted: true });
    expect(getUser(harness, user.id).emailVerifiedAt).not.toBeNull();
    expectWelcomeBonus(harness, user.id);
  });

  it("rolls back the password change and token consumption when session revocation fails", () => {
    const session = register(harness, { email: "atomic-reset@example.com" });
    const reset = requestReset(harness, "atomic-reset@example.com");
    const before = getUser(harness, session.user.id);
    const sessionsBefore = countRows(harness.client, "sessions");

    harness.client.sqlite.exec(
      "CREATE TRIGGER fail_session_revocation BEFORE DELETE ON sessions " +
        "BEGIN SELECT RAISE(ABORT, 'forced session delete failure'); END;",
    );

    expect(() => harness.service.resetPassword(reset.token, NEW_PASSWORD)).toThrow();

    const unchanged = getUser(harness, session.user.id);
    expect(unchanged.passwordHash).toBe(before.passwordHash);
    expect(harness.crypto.verifyPassword(OLD_PASSWORD, unchanged.passwordHash)).toBe(true);
    expect(harness.crypto.verifyPassword(NEW_PASSWORD, unchanged.passwordHash)).toBe(false);
    expect(unchanged.updatedAt).toBe(before.updatedAt);
    expect(getSingleResetTokenRow(harness).usedAt).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(sessionsBefore);
    expect(harness.auth.loadSession(session.token)?.user.id).toBe(session.user.id);

    harness.client.sqlite.exec("DROP TRIGGER fail_session_revocation");

    harness.service.resetPassword(reset.token, NEW_PASSWORD);
    expect(
      harness.crypto.verifyPassword(NEW_PASSWORD, getUser(harness, session.user.id).passwordHash),
    ).toBe(true);
    expect(countRows(harness.client, "sessions")).toBe(0);
    expect(getSingleResetTokenRow(harness).usedAt).not.toBeNull();
  });
});
