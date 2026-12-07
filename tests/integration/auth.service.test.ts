import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import {
  ledgerAccounts,
  ledgerEntries,
  ledgerTransactions,
  sessions,
  users,
} from "../../src/db/schema.js";
import { AppError, type ErrorCode } from "../../src/domain/errors.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type Crypto, createCrypto } from "../../src/lib/crypto.js";
import {
  type Address,
  type AuthService,
  createAuthService,
  type RegisterInput,
} from "../../src/services/auth.service.js";
import { createLedgerService, type LedgerService } from "../../src/services/ledger.service.js";
import {
  countRows,
  createSession,
  createTestConfig,
  createTestDb,
  createUser,
  type TestDb,
  type UserRow,
} from "../helpers/index.js";

// M2-02 fixed contract (manager-defined):
// - Plain synchronous auth service over the real temporary SQLite database, real ledger,
//   real clock, and real crypto. No Effect wrapper, no mocks.
// - Registration normalizes the email, stores only the M2-01 scrypt hash, signs the user in,
//   and does not grant the welcome bonus.
// - Sessions are 32-byte opaque tokens stored only as SHA-256 hex, expire after
//   config.sessionTtlDays days, and rotate on login when a previous token is supplied.
// - Wrong password and unknown email share one generic French message and one
//   UNAUTHENTICATED code. Suspended users get ACCOUNT_SUSPENDED.
// - markEmailVerified grants the 1000 MAD welcome bonus exactly once through the real
//   ledger, atomically with the user update.

const DAY_MS = 24 * 60 * 60 * 1000;
const REAL_NOW = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
const VALID_PASSWORD = "Secret123";
const VALID_REGISTRATION: RegisterInput = {
  name: "Karim Haddad",
  email: "karim@example.com",
  password: VALID_PASSWORD,
};

type Harness = {
  db: TestDb;
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  ledger: LedgerService;
  service: AuthService;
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
    const ledger = createLedgerService(db.client);
    const service = createAuthService({ client: db.client, crypto, clock, config });

    return {
      db,
      client: db.client,
      config,
      clock,
      crypto,
      ledger,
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
  return h.service.register({ ...VALID_REGISTRATION, ...overrides });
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
  return error;
}

function getUser(h: Harness, userId: string): UserRow {
  const row = h.client.db.select().from(users).where(eq(users.id, userId)).get();
  if (row === undefined) {
    throw new Error(`Expected user ${userId} in the database`);
  }
  return row;
}

function getSingleSession(h: Harness) {
  const rows = h.client.db.select().from(sessions).all();
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) {
    throw new Error("Expected one session row");
  }
  return row;
}

function findSessionByToken(h: Harness, token: string) {
  return h.client.db
    .select()
    .from(sessions)
    .where(eq(sessions.tokenHash, h.crypto.sha256Hex(token)))
    .get();
}

function deleteSessionByToken(h: Harness, token: string): void {
  h.client.db
    .delete(sessions)
    .where(eq(sessions.tokenHash, h.crypto.sha256Hex(token)))
    .run();
}

function ledgerSnapshot(h: Harness) {
  return {
    transactions: h.client.db.select().from(ledgerTransactions).all(),
    entries: h.client.db.select().from(ledgerEntries).all(),
    accounts: h.client.db.select().from(ledgerAccounts).all(),
  };
}

function expectWelcomeBonusLedger(h: Harness, userId: string): void {
  const { transactions, entries, accounts } = ledgerSnapshot(h);

  expect(transactions).toHaveLength(1);
  expect(transactions[0]?.type).toBe("WELCOME_BONUS_MAD");
  expect(entries).toHaveLength(2);
  expect(entries.reduce((total, entry) => total + entry.amount, 0)).toBe(0);

  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const userEntry = entries.find((entry) => {
    const account = accountsById.get(entry.accountId);
    return (
      account?.ownerType === "USER" && account.ownerId === userId && account.kind === "USER_MAD"
    );
  });
  const systemEntry = entries.find((entry) => {
    const account = accountsById.get(entry.accountId);
    return (
      account?.ownerType === "SYSTEM" &&
      account.ownerId === "SYSTEM" &&
      account.kind === "SYSTEM_MAD"
    );
  });

  expect(userEntry?.amount).toBe(100_000);
  expect(systemEntry?.amount).toBe(-100_000);
  expect(
    h.ledger.getBalance({
      ownerType: "USER",
      ownerId: userId,
      kind: "USER_MAD",
      currency: "MAD",
    }),
  ).toBe(100_000);
  expect(h.ledger.getBalancesForUser(userId).mad).toBe(100_000);
}

function dumpAllTables(h: Harness): string {
  const tableRows = h.client.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;

  return JSON.stringify(
    tableRows.map(({ name }) => ({
      table: name,
      rows: h.client.sqlite.prepare(`SELECT * FROM "${name}"`).all(),
    })),
  );
}

describe("register", () => {
  it("normalizes the email and persists a hashed password with a fresh seven-day session", () => {
    const issuedAt = harness.clock.now();
    const session = register(harness, {
      name: "Karim Haddad",
      email: "  Karim.Haddad@Example.COM  ",
      password: VALID_PASSWORD,
      ip: "203.0.113.7",
      userAgent: "vitest-agent/1.0",
    });

    expect(session.user.id).toBeTypeOf("string");
    expect(session.user.id.length).toBeGreaterThan(0);
    expect(session.user).toMatchObject({
      name: "Karim Haddad",
      email: "karim.haddad@example.com",
      role: "USER",
      status: "ACTIVE",
      emailVerified: false,
      kycStatus: "NOT_SUBMITTED",
    });
    expect(session.user).not.toHaveProperty("passwordHash");

    const user = getUser(harness, session.user.id);
    expect(user.email).toBe("karim.haddad@example.com");
    expect(user.name).toBe("Karim Haddad");
    expect(user.role).toBe("USER");
    expect(user.status).toBe("ACTIVE");
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.kycStatus).toBe("NOT_SUBMITTED");
    expect(user.welcomeBonusGrantedAt).toBeNull();

    const hashParts = user.passwordHash.split("$");
    expect(hashParts).toHaveLength(6);
    expect(hashParts.slice(0, 4)).toEqual(["scrypt", "32768", "8", "1"]);
    expect(Buffer.from(hashParts[4] ?? "", "base64url")).toHaveLength(16);
    expect(Buffer.from(hashParts[5] ?? "", "base64url")).toHaveLength(64);
    expect(harness.crypto.verifyPassword(VALID_PASSWORD, user.passwordHash)).toBe(true);
    expect(harness.crypto.verifyPassword("WrongPassword1", user.passwordHash)).toBe(false);
    expect(user.passwordHash).not.toContain(VALID_PASSWORD);

    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(session.token, "base64url")).toHaveLength(32);
    expect(session.csrfToken.length).toBeGreaterThan(0);

    const sessionRow = getSingleSession(harness);
    expect(sessionRow.userId).toBe(user.id);
    expect(sessionRow.tokenHash).toBe(harness.crypto.sha256Hex(session.token));
    expect(sessionRow.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionRow.tokenHash).not.toBe(session.token);
    expect(sessionRow.csrfToken).toBe(session.csrfToken);
    expect(sessionRow.expiresAt).toBe(issuedAt + 7 * DAY_MS);
    expect(session.expiresAt).toBe(sessionRow.expiresAt);
    expect(sessionRow.ip).toBe("203.0.113.7");
    expect(sessionRow.userAgent).toBe("vitest-agent/1.0");
    expect(harness.config.sessionTtlDays).toBe(7);

    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);
  });

  it("rejects a duplicate email case-insensitively without a second user or session", () => {
    const first = register(harness);

    const error = expectAppError(
      () =>
        register(harness, {
          name: "Autre Personne",
          email: "  KARIM@EXAMPLE.COM ",
          password: "Autre123",
        }),
      "EMAIL_TAKEN",
    );

    expect(error.message.length).toBeGreaterThan(0);
    expect(countRows(harness.client, "users")).toBe(1);
    expect(countRows(harness.client, "sessions")).toBe(1);
    expect(getUser(harness, first.user.id).email).toBe("karim@example.com");
  });

  const INVALID_REGISTRATIONS: Array<{ label: string; input: Partial<RegisterInput> }> = [
    { label: "a name shorter than two characters", input: { name: "A" } },
    { label: "a name longer than eighty characters", input: { name: "N".repeat(81) } },
    { label: "a malformed email without a domain", input: { email: "karim@" } },
    { label: "a malformed email without a local part", input: { email: "@example.com" } },
    { label: "a password shorter than eight characters", input: { password: "Ab1" } },
    { label: "a password without a letter", input: { password: "123456789" } },
    { label: "a password without a digit", input: { password: "abcdefghi" } },
  ];

  it.each(INVALID_REGISTRATIONS)(
    "rejects $label with VALIDATION_ERROR and persists nothing",
    ({ input }) => {
      expectAppError(() => register(harness, input), "VALIDATION_ERROR");
      expect(countRows(harness.client, "users")).toBe(0);
      expect(countRows(harness.client, "sessions")).toBe(0);
    },
  );

  it("accepts the two- and eighty-character name bounds and an eight-character password", () => {
    const shortestName = register(harness, {
      name: "Al",
      email: "min@example.com",
      password: "Abcdefg1",
    });
    const longestName = register(harness, {
      name: "N".repeat(80),
      email: "max@example.com",
      password: "Abcdefg1",
    });

    expect(shortestName.user.name).toBe("Al");
    expect(longestName.user.name).toBe("N".repeat(80));
    expect(countRows(harness.client, "users")).toBe(2);
    expect(countRows(harness.client, "sessions")).toBe(2);
  });
});

describe("login", () => {
  it("rotates the supplied session, allows unverified users, and keeps other sessions", () => {
    const first = register(harness, { email: "  Login.User@Example.COM  " });
    expect(first.user.emailVerified).toBe(false);

    const rotated = harness.service.login({
      email: "  LOGIN.USER@EXAMPLE.COM ",
      password: VALID_PASSWORD,
      previousSessionToken: first.token,
      ip: "198.51.100.9",
      userAgent: "vitest-login",
    });

    expect(rotated.user.id).toBe(first.user.id);
    expect(rotated.user.emailVerified).toBe(false);
    expect(rotated.token).not.toBe(first.token);
    expect(rotated.expiresAt).toBe(harness.clock.now() + 7 * DAY_MS);
    expect(harness.service.loadSession(first.token)).toBeNull();

    const rotatedRow = findSessionByToken(harness, rotated.token);
    expect(rotatedRow?.ip).toBe("198.51.100.9");
    expect(rotatedRow?.userAgent).toBe("vitest-login");
    expect(harness.service.loadSession(rotated.token)?.user.id).toBe(first.user.id);
    expect(countRows(harness.client, "sessions")).toBe(1);

    const second = harness.service.login({
      email: "login.user@example.com",
      password: VALID_PASSWORD,
    });

    expect(second.token).not.toBe(rotated.token);
    expect(countRows(harness.client, "sessions")).toBe(2);
    expect(harness.service.loadSession(rotated.token)?.user.id).toBe(first.user.id);
    expect(harness.service.loadSession(second.token)?.user.id).toBe(first.user.id);
  });

  it("returns the same UNAUTHENTICATED error for a wrong password and an unknown email", () => {
    register(harness);

    const wrongPassword = expectAppError(
      () => harness.service.login({ email: "karim@example.com", password: "WrongPassword1" }),
      "UNAUTHENTICATED",
    );
    const unknownEmail = expectAppError(
      () => harness.service.login({ email: "ghost@example.com", password: "WrongPassword1" }),
      "UNAUTHENTICATED",
    );

    expect(wrongPassword.message).toBe(unknownEmail.message);
    expect(wrongPassword.message.length).toBeGreaterThan(0);
    expect(countRows(harness.client, "sessions")).toBe(1);
    expect(countRows(harness.client, "users")).toBe(1);
  });

  it("rejects a suspended user with ACCOUNT_SUSPENDED and creates no session", () => {
    const session = register(harness);
    harness.client.db
      .update(users)
      .set({ status: "SUSPENDED" })
      .where(eq(users.id, session.user.id))
      .run();

    const before = countRows(harness.client, "sessions");
    expectAppError(
      () =>
        harness.service.login({
          email: VALID_REGISTRATION.email,
          password: VALID_PASSWORD,
        }),
      "ACCOUNT_SUSPENDED",
    );

    expect(countRows(harness.client, "sessions")).toBe(before);
    expect(harness.service.loadSession(session.token)).toBeNull();
  });
});

describe("loadSession", () => {
  it("returns the session id, CSRF token, expiry, and public user without the password hash", () => {
    const session = register(harness);
    const loaded = harness.service.loadSession(session.token);
    if (loaded === null) {
      throw new Error("Expected a live session");
    }

    const row = getSingleSession(harness);
    expect(loaded.sessionId).toBe(row.id);
    expect(loaded.csrfToken).toBe(session.csrfToken);
    expect(loaded.expiresAt).toBe(session.expiresAt);
    expect(loaded.user).toEqual(session.user);
    expect(loaded.user).not.toHaveProperty("passwordHash");
    expect(JSON.stringify(loaded.user)).not.toContain(
      getUser(harness, session.user.id).passwordHash,
    );
  });

  it("returns null for unknown, suspended, deleted, and expired sessions", () => {
    const session = register(harness);
    expect(harness.service.loadSession(harness.crypto.randomSessionToken())).toBeNull();

    const suspended = createUser(harness.client, {
      email: "suspended@example.com",
      status: "SUSPENDED",
    });
    const suspendedSession = createSession(harness.client, suspended.id, { now: REAL_NOW });
    expect(harness.service.loadSession(suspendedSession.token)).toBeNull();

    const deleted = createSession(harness.client, session.user.id);
    expect(harness.service.loadSession(deleted.token)).not.toBeNull();
    deleteSessionByToken(harness, deleted.token);
    expect(harness.service.loadSession(deleted.token)).toBeNull();

    harness.setNow(session.expiresAt + 1);
    expect(harness.service.loadSession(session.token)).toBeNull();
    expect(findSessionByToken(harness, session.token)).toBeUndefined();
  });
});

describe("logout", () => {
  it("deletes the session by token hash and is idempotent", () => {
    const session = register(harness);
    expect(countRows(harness.client, "sessions")).toBe(1);

    harness.service.logout(session.token);
    expect(countRows(harness.client, "sessions")).toBe(0);
    expect(harness.service.loadSession(session.token)).toBeNull();

    expect(() => harness.service.logout(session.token)).not.toThrow();
    expect(() => harness.service.logout(harness.crypto.randomSessionToken())).not.toThrow();
    expect(countRows(harness.client, "sessions")).toBe(0);
  });
});

describe("getMe", () => {
  it("returns the public user fields and null for a missing user", () => {
    const session = register(harness);
    const me = harness.service.getMe(session.user.id);

    expect(me).toEqual(session.user);
    expect(me).not.toHaveProperty("passwordHash");
    expect(JSON.stringify(me)).not.toContain(getUser(harness, session.user.id).passwordHash);
    expect(harness.service.getMe(harness.crypto.randomUuid())).toBeNull();
  });
});

describe("revokeAllSessions", () => {
  it("deletes every session for the user, keeps other users, and returns the count", () => {
    const session = register(harness);
    const extraOne = createSession(harness.client, session.user.id);
    const extraTwo = createSession(harness.client, session.user.id);
    const other = createUser(harness.client, { email: "other@example.com" });
    const otherSession = createSession(harness.client, other.id);

    expect(harness.service.revokeAllSessions(session.user.id)).toBe(3);
    expect(countRows(harness.client, "sessions")).toBe(1);
    expect(harness.service.loadSession(session.token)).toBeNull();
    expect(harness.service.loadSession(extraOne.token)).toBeNull();
    expect(harness.service.loadSession(extraTwo.token)).toBeNull();
    expect(harness.service.loadSession(otherSession.token)?.user.id).toBe(other.id);
    expect(harness.service.revokeAllSessions(session.user.id)).toBe(0);
    expect(harness.service.revokeAllSessions("missing-user")).toBe(0);
  });
});

describe("updateProfile", () => {
  it("updates a trimmed name and a default address, and can clear the address", () => {
    const session = register(harness);
    const address: Address = {
      full_name: "Karim Haddad",
      phone: "+212600000000",
      line1: "12 Rue des Tests",
      line2: null,
      city: "Casablanca",
      postal_code: "20000",
      country: "MA",
    };

    const renamed = harness.service.updateProfile(session.user.id, { name: "  Karim Modifie  " });
    expect(renamed.name).toBe("Karim Modifie");
    expect(getUser(harness, session.user.id).name).toBe("Karim Modifie");

    const withAddress = harness.service.updateProfile(session.user.id, {
      defaultAddress: address,
    });
    expect(withAddress.defaultAddress).toEqual(address);
    expect(getUser(harness, session.user.id).defaultAddressJson).toBe(JSON.stringify(address));

    const cleared = harness.service.updateProfile(session.user.id, { defaultAddress: null });
    expect(cleared.defaultAddress).toBeNull();
    expect(getUser(harness, session.user.id).defaultAddressJson).toBeNull();
  });

  it("rejects an invalid name and returns NOT_FOUND for an unknown user", () => {
    const session = register(harness);

    expectAppError(
      () => harness.service.updateProfile(session.user.id, { name: " A " }),
      "VALIDATION_ERROR",
    );
    expect(getUser(harness, session.user.id).name).toBe(VALID_REGISTRATION.name);

    expectAppError(
      () => harness.service.updateProfile("missing-user", { name: "Nouveau Nom" }),
      "NOT_FOUND",
    );
  });
});

describe("changePassword", () => {
  it("revokes every session and accepts only the new password when no session is kept", () => {
    const session = register(harness);
    const extra = createSession(harness.client, session.user.id);
    const newPassword = "Nouveau456";

    harness.service.changePassword(session.user.id, VALID_PASSWORD, newPassword);

    const user = getUser(harness, session.user.id);
    expect(harness.crypto.verifyPassword(newPassword, user.passwordHash)).toBe(true);
    expect(harness.crypto.verifyPassword(VALID_PASSWORD, user.passwordHash)).toBe(false);
    expect(harness.service.loadSession(session.token)).toBeNull();
    expect(harness.service.loadSession(extra.token)).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(0);
  });

  it("keeps only the supplied session when one is kept", () => {
    const first = register(harness);
    const current = createSession(harness.client, first.user.id);
    const other = createSession(harness.client, first.user.id);

    harness.service.changePassword(first.user.id, VALID_PASSWORD, "Nouveau456", current.id);

    expect(harness.service.loadSession(current.token)?.user.id).toBe(first.user.id);
    expect(harness.service.loadSession(other.token)).toBeNull();
    expect(harness.service.loadSession(first.token)).toBeNull();
    expect(countRows(harness.client, "sessions")).toBe(1);
  });

  it("rejects a wrong current password, an invalid new password, and an unknown user", () => {
    const session = register(harness);
    const originalHash = getUser(harness, session.user.id).passwordHash;

    expectAppError(
      () => harness.service.changePassword(session.user.id, "WrongPassword1", "Nouveau456"),
      "UNAUTHENTICATED",
    );
    expectAppError(
      () => harness.service.changePassword(session.user.id, VALID_PASSWORD, "sanschiffre"),
      "VALIDATION_ERROR",
    );
    expect(getUser(harness, session.user.id).passwordHash).toBe(originalHash);

    expectAppError(
      () => harness.service.changePassword("missing-user", VALID_PASSWORD, "Nouveau456"),
      "NOT_FOUND",
    );
  });
});

describe("markEmailVerified", () => {
  it("verifies the user and grants the 1000 MAD welcome bonus exactly once", () => {
    const session = register(harness);

    const first = harness.service.markEmailVerified(session.user.id);
    expect(first.granted).toBe(true);
    expect(first.user.id).toBe(session.user.id);
    expect(first.user.emailVerified).toBe(true);
    expect(first.user).not.toHaveProperty("passwordHash");

    const verifiedUser = getUser(harness, session.user.id);
    expect(verifiedUser.emailVerifiedAt).toBeTypeOf("number");
    expect(verifiedUser.welcomeBonusGrantedAt).toBeTypeOf("number");
    const verifiedAt = verifiedUser.emailVerifiedAt;
    const grantedAt = verifiedUser.welcomeBonusGrantedAt;
    expectWelcomeBonusLedger(harness, session.user.id);

    const second = harness.service.markEmailVerified(session.user.id);
    expect(second.granted).toBe(false);
    expect(second.user.emailVerified).toBe(true);

    const repeatedUser = getUser(harness, session.user.id);
    expect(repeatedUser.emailVerifiedAt).toBe(verifiedAt);
    expect(repeatedUser.welcomeBonusGrantedAt).toBe(grantedAt);
    expect(countRows(harness.client, "ledger_transactions")).toBe(1);
    expect(countRows(harness.client, "ledger_entries")).toBe(2);
    expect(harness.ledger.getBalancesForUser(session.user.id).mad).toBe(100_000);
  });

  it("grants the bonus once to an already-verified user who never received it", () => {
    const verifiedAt = REAL_NOW - DAY_MS;
    const user = createUser(harness.client, {
      email: "already-verified@example.com",
      emailVerifiedAt: verifiedAt,
      welcomeBonusGrantedAt: null,
    });

    const first = harness.service.markEmailVerified(user.id);
    expect(first.granted).toBe(true);
    expect(first.user.emailVerified).toBe(true);
    expect(getUser(harness, user.id).emailVerifiedAt).toBe(verifiedAt);
    expect(getUser(harness, user.id).welcomeBonusGrantedAt).toBeTypeOf("number");
    expectWelcomeBonusLedger(harness, user.id);

    const second = harness.service.markEmailVerified(user.id);
    expect(second.granted).toBe(false);
    expect(countRows(harness.client, "ledger_transactions")).toBe(1);
    expect(countRows(harness.client, "ledger_entries")).toBe(2);
    expect(harness.ledger.getBalancesForUser(user.id).mad).toBe(100_000);
  });

  it("returns NOT_FOUND for an unknown user without touching the ledger", () => {
    expectAppError(() => harness.service.markEmailVerified("missing-user"), "NOT_FOUND");
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
  });

  it("rolls back the verification when the ledger write fails", () => {
    const session = register(harness);
    harness.client.sqlite.exec(
      "CREATE TRIGGER fail_welcome_bonus BEFORE INSERT ON ledger_transactions " +
        "BEGIN SELECT RAISE(ABORT, 'forced welcome bonus failure'); END;",
    );

    expect(() => harness.service.markEmailVerified(session.user.id)).toThrow();

    const user = getUser(harness, session.user.id);
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.welcomeBonusGrantedAt).toBeNull();
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);
  });

  it("rolls back the bonus when the user verification update fails", () => {
    const session = register(harness);
    harness.client.sqlite.exec(
      "CREATE TRIGGER fail_user_verification BEFORE UPDATE ON users " +
        "BEGIN SELECT RAISE(ABORT, 'forced user update failure'); END;",
    );

    expect(() => harness.service.markEmailVerified(session.user.id)).toThrow();

    const user = getUser(harness, session.user.id);
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.welcomeBonusGrantedAt).toBeNull();
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(countRows(harness.client, "ledger_entries")).toBe(0);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);
  });
});

describe("secret storage", () => {
  it("never persists the plaintext password or session token", () => {
    const password = "S3cret-Passw0rd!";
    const session = register(harness, { email: "secret@example.com", password });
    const user = getUser(harness, session.user.id);
    const sessionRow = getSingleSession(harness);

    expect(user.passwordHash).not.toBe(password);
    expect(user.passwordHash).not.toContain(password);
    expect(sessionRow.tokenHash).not.toBe(session.token);

    const dump = dumpAllTables(harness);
    expect(dump).not.toContain(password);
    expect(dump).not.toContain(session.token);
  });
});
