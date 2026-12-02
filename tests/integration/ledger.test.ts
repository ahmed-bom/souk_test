import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, type DbClient, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import {
  type AccountKind,
  expectedCurrencyForKind,
  expectedOwnerTypeForKind,
  type LedgerAccountRef,
  type LedgerLine,
  type LedgerPosting,
  TRANSACTION_TYPES,
  type TransactionType,
} from "../../src/domain/ledger.js";
import {
  createLedgerService,
  InsufficientFundsError,
  type LedgerService,
} from "../../src/services/ledger.service.js";
import { createUser } from "../helpers/factories.js";

// M1-06 fixed contract (manager-defined):
// - post(posting) writes one ledger_transactions row plus >= 2 balanced entries, atomically.
// - Accounts are created lazily with the unique (ownerType, ownerId, kind, currency) tuple.
// - getBalance is SUM(entries.amount), zero for a missing account.
// - getBalancesForUser aggregates MAD, AM available, and AM held, never system or platform.
// - A posting that would make any touched USER account negative throws InsufficientFundsError
//   and rolls back completely. System and platform accounts may go negative.
//
// Tests use a real temporary SQLite file and the real service. No mocks, no repository data/.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryDataDir = path.resolve(repoRoot, "data");

const USER_IDS = ["user-a", "user-b", "user-c"] as const;
const USER_KINDS = ["USER_MAD", "USER_AM_AVAILABLE", "USER_AM_HELD"] as const;
type UserKind = (typeof USER_KINDS)[number];

const NON_USER_KINDS = [
  ["SYSTEM_MAD", "DEMO_TOPUP_MAD"],
  ["SYSTEM_AM", "BUY_AM"],
  ["PLATFORM_AM_ESCROW", "ESCROW_RELEASE"],
  ["PLATFORM_AM_REVENUE", "FEE_CREDIT"],
] as const satisfies ReadonlyArray<readonly [AccountKind, TransactionType]>;

const SYSTEM_MAD: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
};

const SYSTEM_AM: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_AM",
  currency: "AM",
};

const PLATFORM_ESCROW: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_ESCROW",
  currency: "AM",
};

const PLATFORM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

function userAccount(ownerId: string, kind: UserKind): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId,
    kind,
    currency: kind === "USER_MAD" ? "MAD" : "AM",
  };
}

function systemCounterpart(kind: AccountKind): LedgerAccountRef {
  return expectedCurrencyForKind(kind) === "MAD" ? SYSTEM_MAD : SYSTEM_AM;
}

function propertyCounterpart(
  kind: AccountKind,
  choice: "SYSTEM" | "ESCROW" | "REVENUE",
): LedgerAccountRef {
  if (expectedCurrencyForKind(kind) === "MAD") {
    return SYSTEM_MAD;
  }
  if (choice === "ESCROW") {
    return PLATFORM_ESCROW;
  }
  if (choice === "REVENUE") {
    return PLATFORM_REVENUE;
  }
  return SYSTEM_AM;
}

function accountForKind(kind: AccountKind): LedgerAccountRef {
  const ownerType = expectedOwnerTypeForKind(kind);
  const ownerId = ownerType === "USER" ? "user-1" : ownerType;
  return { ownerType, ownerId, kind, currency: expectedCurrencyForKind(kind) };
}

function posting(
  type: TransactionType,
  referenceId: string,
  lines: LedgerLine[],
  description = "Test ledger posting",
): LedgerPosting {
  return { type, referenceType: "test", referenceId, description, lines };
}

let testDir: string;
const openClients = new Set<DbClient>();

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function createTestLedger(): { client: DbClient; ledger: LedgerService } {
  const file = path.join(testDir, "ledger.db");
  const client = openDatabase(file);
  openClients.add(client);

  const resolved = path.resolve(client.path);
  expect(isInside(tmpdir(), resolved), `${resolved} must be under the temp dir`).toBe(true);
  expect(isInside(repositoryDataDir, resolved), `${resolved} must not be in data/`).toBe(false);
  expect(resolved).not.toBe(path.resolve(repositoryDataDir));

  migrateDatabase(client);
  return { client, ledger: createLedgerService(client) };
}

type LedgerTable = "ledger_accounts" | "ledger_entries" | "ledger_transactions";

function countRows(client: DbClient, table: LedgerTable): number {
  const row = client.sqlite.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as {
    count: number;
  };
  return row.count;
}

function transactionSums(client: DbClient): Array<{ transaction_id: string; total: number }> {
  return client.sqlite
    .prepare(
      "SELECT transaction_id, SUM(amount) AS total FROM ledger_entries GROUP BY transaction_id",
    )
    .all() as Array<{ transaction_id: string; total: number }>;
}

function userAccountTotals(client: DbClient): Array<{ account_id: string; total: number }> {
  return client.sqlite
    .prepare(
      `SELECT a.id AS account_id, COALESCE(SUM(e.amount), 0) AS total
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       WHERE a.owner_type = 'USER'
       GROUP BY a.id`,
    )
    .all() as Array<{ account_id: string; total: number }>;
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the callback to throw");
}

function expectInsufficientFunds(fn: () => unknown): InsufficientFundsError {
  const error = captureError(fn);
  expect(error).toBeInstanceOf(InsufficientFundsError);
  const insufficient = error as InsufficientFundsError;
  expect(insufficient.code).toBe("INSUFFICIENT_FUNDS");
  return insufficient;
}

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), "souk-ledger-"));
});

afterEach(() => {
  for (const client of openClients) {
    closeDatabase(client);
  }
  openClients.clear();
  rmSync(testDir, { recursive: true, force: true });
  expect(existsSync(testDir)).toBe(false);
});

describe("post", () => {
  it("persists one transaction with balanced entries and returns its existing id", () => {
    const { client, ledger } = createTestLedger();
    const id = ledger.post(
      posting(
        "DEMO_TOPUP_MAD",
        "topup-1",
        [
          { account: userAccount("user-1", "USER_MAD"), amount: 100_000 },
          { account: SYSTEM_MAD, amount: -100_000 },
        ],
        "Recharge de démonstration",
      ),
    );

    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);

    const row = client.sqlite
      .prepare(
        "SELECT id, type, reference_type, reference_id, description FROM ledger_transactions WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          type: string;
          reference_type: string;
          reference_id: string;
          description: string | null;
        }
      | undefined;
    expect(row).toEqual({
      id,
      type: "DEMO_TOPUP_MAD",
      reference_type: "test",
      reference_id: "topup-1",
      description: "Recharge de démonstration",
    });

    const entries = client.sqlite
      .prepare("SELECT account_id, amount FROM ledger_entries WHERE transaction_id = ?")
      .all(id) as Array<{ account_id: string; amount: number }>;
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries.reduce((sum, entry) => sum + entry.amount, 0)).toBe(0);
    expect(countRows(client, "ledger_transactions")).toBe(1);
  });

  it("creates accounts lazily with the exact tuple and reuses the same account id", () => {
    const { client, ledger } = createTestLedger();
    const user = userAccount("user-1", "USER_MAD");

    expect(ledger.getAccount(user)).toBeNull();
    expect(ledger.getAccount(SYSTEM_MAD)).toBeNull();

    const firstId = ledger.post(
      posting("DEMO_TOPUP_MAD", "first", [
        { account: user, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ]),
    );
    const userRow = ledger.getAccount(user);
    const systemRow = ledger.getAccount(SYSTEM_MAD);

    expect(userRow).toMatchObject({
      ownerType: "USER",
      ownerId: "user-1",
      kind: "USER_MAD",
      currency: "MAD",
    });
    expect(systemRow).toMatchObject({
      ownerType: "SYSTEM",
      ownerId: "SYSTEM",
      kind: "SYSTEM_MAD",
      currency: "MAD",
    });
    expect(userRow?.id).toBeTruthy();
    expect(systemRow?.id).toBeTruthy();
    expect(countRows(client, "ledger_accounts")).toBe(2);

    const secondId = ledger.post(
      posting("DEMO_TOPUP_MAD", "second", [
        { account: user, amount: 500 },
        { account: SYSTEM_MAD, amount: -500 },
      ]),
    );

    expect(secondId).not.toBe(firstId);
    expect(countRows(client, "ledger_accounts")).toBe(2);
    expect(ledger.getAccount(user)?.id).toBe(userRow?.id);
    expect(ledger.getAccount(SYSTEM_MAD)?.id).toBe(systemRow?.id);

    const tuples = client.sqlite
      .prepare(
        "SELECT owner_type, owner_id, kind, currency FROM ledger_accounts ORDER BY owner_type, kind",
      )
      .all();
    expect(tuples).toEqual([
      { owner_type: "SYSTEM", owner_id: "SYSTEM", kind: "SYSTEM_MAD", currency: "MAD" },
      { owner_type: "USER", owner_id: "user-1", kind: "USER_MAD", currency: "MAD" },
    ]);
  });

  it("reuses one account when the same account appears more than once in a posting", () => {
    const { client, ledger } = createTestLedger();
    const available = userAccount("user-1", "USER_AM_AVAILABLE");
    const held = userAccount("user-1", "USER_AM_HELD");

    ledger.post(
      posting("BUY_AM", "fund", [
        { account: available, amount: 1_000 },
        { account: SYSTEM_AM, amount: -1_000 },
      ]),
    );

    const transactionId = ledger.post(
      posting("OFFER_HOLD", "reuse", [
        { account: held, amount: 400 },
        { account: held, amount: 600 },
        { account: available, amount: -1_000 },
      ]),
    );

    const heldRow = ledger.getAccount(held);
    expect(heldRow).not.toBeNull();

    const entries = client.sqlite
      .prepare("SELECT account_id FROM ledger_entries WHERE transaction_id = ?")
      .all(transactionId) as Array<{ account_id: string }>;
    expect(entries).toHaveLength(3);
    expect(entries.filter((entry) => entry.account_id === heldRow?.id)).toHaveLength(2);

    const heldAccounts = client.sqlite
      .prepare(
        "SELECT id FROM ledger_accounts WHERE owner_type = 'USER' AND owner_id = 'user-1' AND kind = 'USER_AM_HELD'",
      )
      .all();
    expect(heldAccounts).toHaveLength(1);
    expect(ledger.getBalance(held)).toBe(1_000);
    expect(ledger.getBalance(available)).toBe(0);
  });

  it("stores createdBy referencing a real user and accepts an omitted description", () => {
    const { client, ledger } = createTestLedger();
    const actor = createUser(client, { id: "actor-1" });
    const user = userAccount("user-1", "USER_MAD");

    const transactionId = ledger.post({
      type: "DEMO_TOPUP_MAD",
      referenceType: "test",
      referenceId: "with-actor",
      createdBy: actor.id,
      lines: [
        { account: user, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ],
    });

    const row = client.sqlite
      .prepare("SELECT created_by, description FROM ledger_transactions WHERE id = ?")
      .get(transactionId) as { created_by: string | null; description: string | null };
    expect(row).toEqual({ created_by: actor.id, description: null });
    expect(ledger.getBalance(user)).toBe(1_000);
  });

  it("accepts all seventeen transaction types for a balanced posting", () => {
    const { client, ledger } = createTestLedger();
    const user = userAccount("user-1", "USER_MAD");

    const ids = TRANSACTION_TYPES.map((type: TransactionType) =>
      ledger.post(
        posting(type, `type-${type}`, [
          { account: user, amount: 100 },
          { account: SYSTEM_MAD, amount: -100 },
        ]),
      ),
    );

    expect(TRANSACTION_TYPES).toHaveLength(17);
    expect(new Set(ids).size).toBe(TRANSACTION_TYPES.length);
    expect(countRows(client, "ledger_transactions")).toBe(TRANSACTION_TYPES.length);

    const storedTypes = client.sqlite
      .prepare("SELECT type FROM ledger_transactions")
      .all() as Array<{
      type: string;
    }>;
    expect(storedTypes.map((row) => row.type).sort()).toEqual([...TRANSACTION_TYPES].sort());
    for (const row of transactionSums(client)) {
      expect(row.total).toBe(0);
    }
  });

  it("returns null for an account that has never been posted to", () => {
    const { ledger } = createTestLedger();

    expect(ledger.getAccount(userAccount("ghost", "USER_MAD"))).toBeNull();
    expect(ledger.getAccount(SYSTEM_AM)).toBeNull();
  });
});

describe("getBalance", () => {
  it("returns zero for a missing account", () => {
    const { ledger } = createTestLedger();

    expect(ledger.getBalance(userAccount("ghost", "USER_MAD"))).toBe(0);
    expect(ledger.getBalance(SYSTEM_MAD)).toBe(0);
  });

  it("accumulates multiple postings and matches the sum of the ledger entries", () => {
    const { client, ledger } = createTestLedger();
    const user = userAccount("user-1", "USER_MAD");

    ledger.post(
      posting("WELCOME_BONUS_MAD", "bonus", [
        { account: user, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ]),
    );
    ledger.post(
      posting("DEMO_TOPUP_MAD", "topup", [
        { account: user, amount: 250 },
        { account: SYSTEM_MAD, amount: -250 },
      ]),
    );

    expect(ledger.getBalance(user)).toBe(1_250);

    const row = client.sqlite
      .prepare(
        `SELECT COALESCE(SUM(e.amount), 0) AS total
         FROM ledger_entries e
         JOIN ledger_accounts a ON a.id = e.account_id
         WHERE a.owner_type = ? AND a.owner_id = ? AND a.kind = ? AND a.currency = ?`,
      )
      .get("USER", "user-1", "USER_MAD", "MAD") as { total: number };
    expect(row.total).toBe(1_250);
  });
});

describe("getBalancesForUser", () => {
  it("aggregates MAD, available AM, and held AM with zeros for missing kinds", () => {
    const { ledger } = createTestLedger();
    const userOneMad = userAccount("user-1", "USER_MAD");
    const userOneAvailable = userAccount("user-1", "USER_AM_AVAILABLE");
    const userOneHeld = userAccount("user-1", "USER_AM_HELD");
    const userTwoMad = userAccount("user-2", "USER_MAD");

    ledger.post(
      posting("WELCOME_BONUS_MAD", "mad", [
        { account: userOneMad, amount: 10_000 },
        { account: SYSTEM_MAD, amount: -10_000 },
      ]),
    );
    ledger.post(
      posting("BUY_AM", "available", [
        { account: userOneAvailable, amount: 20_000 },
        { account: SYSTEM_AM, amount: -20_000 },
      ]),
    );
    ledger.post(
      posting("OFFER_HOLD", "held", [
        { account: userOneHeld, amount: 5_000 },
        { account: userOneAvailable, amount: -5_000 },
      ]),
    );
    ledger.post(
      posting("WELCOME_BONUS_MAD", "other-user", [
        { account: userTwoMad, amount: 3_000 },
        { account: SYSTEM_MAD, amount: -3_000 },
      ]),
    );

    expect(ledger.getBalancesForUser("user-1")).toEqual({
      mad: 10_000,
      amAvailable: 15_000,
      amHeld: 5_000,
    });
    expect(ledger.getBalancesForUser("user-2")).toEqual({
      mad: 3_000,
      amAvailable: 0,
      amHeld: 0,
    });
    expect(ledger.getBalancesForUser("missing")).toEqual({
      mad: 0,
      amAvailable: 0,
      amHeld: 0,
    });
  });

  it("excludes system and platform accounts from user balances", () => {
    const { ledger } = createTestLedger();
    const user = userAccount("user-1", "USER_MAD");
    const userAm = userAccount("user-1", "USER_AM_AVAILABLE");

    ledger.post(
      posting("DEMO_TOPUP_MAD", "user-mad", [
        { account: user, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ]),
    );
    ledger.post(
      posting("BUY_AM", "user-am", [
        { account: userAm, amount: 2_000 },
        { account: SYSTEM_AM, amount: -2_000 },
      ]),
    );
    ledger.post(
      posting("FEE_CREDIT", "platform", [
        { account: PLATFORM_REVENUE, amount: -500 },
        { account: userAm, amount: 500 },
      ]),
    );

    expect(ledger.getBalancesForUser("SYSTEM")).toEqual({ mad: 0, amAvailable: 0, amHeld: 0 });
    expect(ledger.getBalancesForUser("PLATFORM")).toEqual({
      mad: 0,
      amAvailable: 0,
      amHeld: 0,
    });
  });
});

describe("user balance guard", () => {
  it.each(USER_KINDS)("rejects a posting that would make %s negative", (kind) => {
    const { client, ledger } = createTestLedger();
    const account = userAccount("user-1", kind);
    const counterpart = systemCounterpart(kind);

    expectInsufficientFunds(() =>
      ledger.post(
        posting("OFFER_HOLD", `negative-${kind}`, [
          { account, amount: -1 },
          { account: counterpart, amount: 1 },
        ]),
      ),
    );

    expect(countRows(client, "ledger_transactions")).toBe(0);
    expect(countRows(client, "ledger_entries")).toBe(0);
    expect(ledger.getBalance(account)).toBe(0);
    expect(ledger.getBalance(counterpart)).toBe(0);
    for (const row of userAccountTotals(client)) {
      expect(row.total).toBeGreaterThanOrEqual(0);
    }
  });

  it("rejects the whole posting when only one touched user account would go negative", () => {
    const { client, ledger } = createTestLedger();
    const mad = userAccount("user-1", "USER_MAD");
    const available = userAccount("user-1", "USER_AM_AVAILABLE");

    ledger.post(
      posting("WELCOME_BONUS_MAD", "bonus", [
        { account: mad, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ]),
    );
    const transactionsBefore = countRows(client, "ledger_transactions");
    const entriesBefore = countRows(client, "ledger_entries");

    expectInsufficientFunds(() =>
      ledger.post(
        posting("BUY_AM", "mixed", [
          { account: SYSTEM_MAD, amount: -1_000 },
          { account: mad, amount: 1_000 },
          { account: SYSTEM_AM, amount: 1 },
          { account: available, amount: -1 },
        ]),
      ),
    );

    expect(countRows(client, "ledger_transactions")).toBe(transactionsBefore);
    expect(countRows(client, "ledger_entries")).toBe(entriesBefore);
    expect(ledger.getBalance(mad)).toBe(1_000);
    expect(ledger.getBalance(available)).toBe(0);
  });

  it("allows a user account to reach exactly zero", () => {
    const { ledger } = createTestLedger();
    const mad = userAccount("user-1", "USER_MAD");

    ledger.post(
      posting("WELCOME_BONUS_MAD", "bonus", [
        { account: mad, amount: 1_000 },
        { account: SYSTEM_MAD, amount: -1_000 },
      ]),
    );
    const id = ledger.post(
      posting("OFFER_HOLD", "to-zero", [
        { account: mad, amount: -1_000 },
        { account: SYSTEM_MAD, amount: 1_000 },
      ]),
    );

    expect(id).toBeTruthy();
    expect(ledger.getBalance(mad)).toBe(0);
  });

  it.each(NON_USER_KINDS)("allows %s to go negative", (kind, type) => {
    const { client, ledger } = createTestLedger();
    const account = accountForKind(kind);
    const user =
      kind === "SYSTEM_MAD"
        ? userAccount("user-1", "USER_MAD")
        : userAccount("user-1", "USER_AM_AVAILABLE");

    const id = ledger.post(
      posting(type, `negative-${kind}`, [
        { account, amount: -1_000 },
        { account: user, amount: 1_000 },
      ]),
    );

    expect(id).toBeTruthy();
    expect(ledger.getBalance(account)).toBe(-1_000);
    expect(ledger.getBalance(user)).toBe(1_000);
    for (const row of transactionSums(client)) {
      expect(row.total).toBe(0);
    }
  });
});

describe("atomicity", () => {
  const invalidPostings: ReadonlyArray<readonly [string, () => LedgerPosting]> = [
    [
      "a single entry",
      () =>
        posting("DEMO_TOPUP_MAD", "single", [
          { account: userAccount("user-1", "USER_MAD"), amount: 1_000 },
        ]),
    ],
    [
      "unbalanced lines",
      () =>
        posting("DEMO_TOPUP_MAD", "unbalanced", [
          { account: userAccount("user-1", "USER_MAD"), amount: 1_000 },
          { account: SYSTEM_MAD, amount: -999 },
        ]),
    ],
    [
      "an unknown transaction type",
      () => ({
        ...posting("DEMO_TOPUP_MAD", "unknown-type", [
          { account: userAccount("user-1", "USER_MAD"), amount: 1_000 },
          { account: SYSTEM_MAD, amount: -1_000 },
        ]),
        type: "ADMIN_ADJUSTMENT" as TransactionType,
      }),
    ],
    [
      "an inconsistent account currency",
      () =>
        posting("DEMO_TOPUP_MAD", "bad-currency", [
          { account: { ...userAccount("user-1", "USER_MAD"), currency: "AM" }, amount: 1_000 },
          { account: SYSTEM_AM, amount: -1_000 },
        ]),
    ],
  ];

  it.each(invalidPostings)("leaves no rows when posting %s", (_label, build) => {
    const { client, ledger } = createTestLedger();
    const error = captureError(() => ledger.post(build()));

    expect(error).toBeInstanceOf(Error);
    expect(countRows(client, "ledger_transactions")).toBe(0);
    expect(countRows(client, "ledger_entries")).toBe(0);
    expect(countRows(client, "ledger_accounts")).toBe(0);
  });

  it("leaves no rows or balance change when the guard fails", () => {
    const { client, ledger } = createTestLedger();
    const user = userAccount("user-1", "USER_MAD");

    expectInsufficientFunds(() =>
      ledger.post(
        posting("OFFER_HOLD", "guard", [
          { account: user, amount: -1 },
          { account: SYSTEM_MAD, amount: 1 },
        ]),
      ),
    );

    expect(countRows(client, "ledger_transactions")).toBe(0);
    expect(countRows(client, "ledger_entries")).toBe(0);
    expect(ledger.getBalance(user)).toBe(0);
    expect(ledger.getBalance(SYSTEM_MAD)).toBe(0);
    for (const row of userAccountTotals(client)) {
      expect(row.total).toBe(0);
    }
  });
});

describe("ledger invariants under random balanced postings", () => {
  it("never leaves a user account negative and keeps every transaction balanced", () => {
    const { client } = createTestLedger();

    const randomOperation = fc.record({
      userId: fc.constantFrom(...USER_IDS),
      kind: fc.constantFrom(...USER_KINDS),
      magnitude: fc.integer({ min: 1, max: 50_000 }),
      positive: fc.boolean(),
      counterpart: fc.constantFrom("SYSTEM", "ESCROW", "REVENUE"),
      type: fc.constantFrom(...TRANSACTION_TYPES),
    });

    fc.assert(
      fc.property(fc.array(randomOperation, { minLength: 1, maxLength: 15 }), (operations) => {
        client.sqlite.prepare("DELETE FROM ledger_entries").run();
        client.sqlite.prepare("DELETE FROM ledger_transactions").run();
        client.sqlite.prepare("DELETE FROM ledger_accounts").run();
        const ledger = createLedgerService(client);

        for (const [index, operation] of operations.entries()) {
          const account = userAccount(operation.userId, operation.kind);
          const counterpart = propertyCounterpart(operation.kind, operation.counterpart);
          const amount = operation.positive ? operation.magnitude : -operation.magnitude;

          try {
            ledger.post(
              posting(operation.type, `property-${index}`, [
                { account, amount },
                { account: counterpart, amount: -amount },
              ]),
            );
          } catch (error) {
            if (!(error instanceof InsufficientFundsError)) {
              throw error;
            }
          }

          for (const row of transactionSums(client)) {
            expect(row.total).toBe(0);
          }
          for (const row of userAccountTotals(client)) {
            expect(row.total).toBeGreaterThanOrEqual(0);
          }

          const balances = ledger.getBalancesForUser(operation.userId);
          expect(balances.mad).toBeGreaterThanOrEqual(0);
          expect(balances.amAvailable).toBeGreaterThanOrEqual(0);
          expect(balances.amHeld).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 100 },
    );
  });
});
