import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRANSACTION_TYPES } from "../../src/domain/ledger.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  createUser,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  postBuyAmSetup,
  postOfferHold,
  postSellAmSetup,
  postWelcomeBonus,
  SYSTEM_MAD,
  userAccount,
} from "../helpers/wallet.js";

// M3-06 fixed admin-ledger contract (manager-defined):
// - Read-only Admin API only (the page is M10-06):
//   GET /api/v1/admin/ledger/accounts
//   GET /api/v1/admin/ledger/transactions
//   GET /api/v1/admin/ledger/transactions/:id
// - Accounts: page/limit default 1/20 max 50, deterministic owner_type/owner_id/kind
//   order, balance computed from entries, no filters.
// - Transactions: type (valid ledger type) and reference_type exact filters,
//   page/limit, newest first with a deterministic tiebreaker, total.
// - Detail: transaction plus every entry; unknown id -> 404; entries sum to zero.
// - POST/PATCH/DELETE are not registered (admin sees 404; authz file covers other roles).
// - User wallet endpoints never expose ledger accounts/entries.
//
// Tests use the real app, real services, real temporary SQLite, real ledger, real
// sessions/CSRF, and a controlled clock. No domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type AccountRow = {
  id: string;
  owner_type: string;
  owner_id: string;
  kind: string;
  currency: string;
  balance: number;
};

type TransactionRow = {
  id: string;
  type: string;
  reference_type: string;
  reference_id: string;
  description: string | null;
  created_by: string | null;
  created_at: number;
};

type EntryRow = {
  id: string;
  account_id: string;
  owner_type: string;
  owner_id: string;
  kind: string;
  currency: string;
  amount: number;
};

type AccountPage = { data: AccountRow[]; page: number; limit: number; total: number };
type TransactionPage = { data: TransactionRow[]; page: number; limit: number; total: number };
type DetailResponse = { data: { transaction: TransactionRow; entries: EntryRow[] } };

const ACCOUNT_KEYS = ["balance", "currency", "id", "kind", "owner_id", "owner_type"].sort();
const TRANSACTION_KEYS = [
  "created_at",
  "created_by",
  "description",
  "id",
  "reference_id",
  "reference_type",
  "type",
].sort();
const ENTRY_KEYS = [
  "account_id",
  "amount",
  "currency",
  "id",
  "kind",
  "owner_id",
  "owner_type",
].sort();

type Fixture = {
  admin: UserRow;
  adminSession: AuthSessionCookies;
  userA: UserRow;
  userB: UserRow;
  transactions: {
    welcomeA: string;
    buyA: string;
    sellA: string;
    holdA: string;
    welcomeB: string;
    topupA: string;
  };
};

let harness: TestHttpApp;
let fixture: Fixture;

function postTopupWithCreator(client: TestHttpApp["client"], userId: string): string {
  return createLedgerService(client).post({
    type: "DEMO_TOPUP_MAD",
    referenceType: "WALLET_TOPUP",
    referenceId: `admin-ledger-topup-${userId}`,
    description: "Rechargement de démonstration",
    createdBy: userId,
    lines: [
      { account: userAccount(userId, "USER_MAD"), amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
    ],
  });
}

beforeEach(() => {
  harness = createTestHttpApp();
  const admin = createAdmin(harness.client, { email: "ledger-admin@example.com" });
  const userA = createKycUser(harness.client, { email: "ledger-user-a@example.com" });
  const userB = createKycUser(harness.client, { email: "ledger-user-b@example.com" });

  fixture = {
    admin,
    adminSession: createAuthSession(harness, admin),
    userA,
    userB,
    transactions: {
      welcomeA: postWelcomeBonus(harness.client, userA.id, 100_000),
      buyA: postBuyAmSetup(harness.client, userA.id, 50_000),
      sellA: postSellAmSetup(harness.client, userA.id, 10_000),
      holdA: postOfferHold(harness.client, userA.id, 5_000),
      welcomeB: postWelcomeBonus(harness.client, userB.id, 70_000),
      topupA: postTopupWithCreator(harness.client, userA.id),
    },
  };
});

afterEach(() => {
  harness.cleanup();
});

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  return body;
}

function expectedAccounts(): AccountRow[] {
  const rows = harness.client.sqlite
    .prepare(
      `SELECT a.id, a.owner_type, a.owner_id, a.kind, a.currency,
              COALESCE(SUM(e.amount), 0) AS balance
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.id
       ORDER BY a.owner_type, a.owner_id, a.kind`,
    )
    .all() as AccountRow[];
  return rows.map((row) => ({ ...row, balance: Number(row.balance) }));
}

function expectedTransactions(): TransactionRow[] {
  return harness.client.sqlite
    .prepare(
      `SELECT id, type, reference_type, reference_id, description, created_by, created_at
       FROM ledger_transactions`,
    )
    .all() as TransactionRow[];
}

function expectedEntries(transactionId: string): EntryRow[] {
  return harness.client.sqlite
    .prepare(
      `SELECT e.id, e.account_id, a.owner_type, a.owner_id, a.kind, a.currency, e.amount
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id
       WHERE e.transaction_id = ?
       ORDER BY e.rowid`,
    )
    .all(transactionId) as EntryRow[];
}

async function getAsAdmin(path: string, query = ""): Promise<Response> {
  return request(harness.app, `${path}${query}`, { cookies: fixture.adminSession.cookies });
}

async function getJsonAsAdmin<T>(path: string, query = ""): Promise<T> {
  const response = await getAsAdmin(path, query);
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

describe("admin ledger accounts", () => {
  it("returns computed balances in deterministic owner/kind order", async () => {
    const response = await getAsAdmin("/api/v1/admin/ledger/accounts");
    expect(response.status).toBe(200);
    const body = (await response.json()) as AccountPage;
    const expected = expectedAccounts();

    expect(body).toEqual({ data: expected, page: 1, limit: 20, total: expected.length });
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(ACCOUNT_KEYS);
      expect(row.balance).toBeTypeOf("number");
    }

    const userMad = body.data.find(
      (row) =>
        row.owner_type === "USER" && row.owner_id === fixture.userA.id && row.kind === "USER_MAD",
    );
    expect(userMad?.balance).toBe(60_900); // welcome + top-up - buy + sell
  });

  it("paginates accounts and rejects invalid page/limit bounds", async () => {
    for (let index = 0; index < 20; index += 1) {
      const extra = createUser(harness.client, { email: `ledger-extra-${index}@example.com` });
      postWelcomeBonus(harness.client, extra.id, 1_000);
    }

    const all = expectedAccounts();
    expect(all.length).toBeGreaterThan(20);

    const pageOne = await getJsonAsAdmin<AccountPage>("/api/v1/admin/ledger/accounts");
    expect(pageOne.page).toBe(1);
    expect(pageOne.limit).toBe(20);
    expect(pageOne.total).toBe(all.length);
    expect(pageOne.data).toEqual(all.slice(0, 20));

    const pageTwo = await getJsonAsAdmin<AccountPage>("/api/v1/admin/ledger/accounts", "?page=2");
    expect(pageTwo.page).toBe(2);
    expect(pageTwo.limit).toBe(20);
    expect(pageTwo.total).toBe(all.length);
    expect(pageTwo.data).toEqual(all.slice(20));

    const maximum = await getJsonAsAdmin<AccountPage>("/api/v1/admin/ledger/accounts", "?limit=50");
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toEqual(all);

    for (const query of ["?page=0", "?limit=0", "?limit=51", "?page=x", "?limit=x"]) {
      await expectError(
        await getAsAdmin("/api/v1/admin/ledger/accounts", query),
        422,
        "VALIDATION_ERROR",
      );
    }
  });
});

describe("admin ledger transactions", () => {
  it("returns newest-first rows with the exact contract fields", async () => {
    const response = await getAsAdmin("/api/v1/admin/ledger/transactions");
    expect(response.status).toBe(200);
    const body = (await response.json()) as TransactionPage;
    const expected = expectedTransactions();

    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(6);
    expect(body.data).toHaveLength(6);

    const byId = new Map(expected.map((row) => [row.id, row]));
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(TRANSACTION_KEYS);
      expect(row).toEqual(byId.get(row.id));
      expect(TRANSACTION_TYPES).toContain(row.type);
      expect(row.id).toMatch(UUID_RE);
    }

    const topup = body.data.find((row) => row.id === fixture.transactions.topupA);
    expect(topup?.created_by).toBe(fixture.userA.id);
    expect(topup?.reference_type).toBe("WALLET_TOPUP");
    expect(topup?.description).toBe("Rechargement de démonstration");

    const timestamps = body.data.map((row) => row.created_at);
    expect(timestamps).toEqual([...timestamps].sort((left, right) => right - left));

    const again = await getJsonAsAdmin<TransactionPage>("/api/v1/admin/ledger/transactions");
    expect(again.data.map((row) => row.id)).toEqual(body.data.map((row) => row.id));
  });

  it("filters by type and reference_type and returns empty filtered pages", async () => {
    const buy = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?type=BUY_AM",
    );
    expect(buy.total).toBe(1);
    expect(buy.data).toHaveLength(1);
    expect(buy.data[0]?.id).toBe(fixture.transactions.buyA);
    expect(buy.data.every((row) => row.type === "BUY_AM")).toBe(true);

    const welcome = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?type=WELCOME_BONUS_MAD",
    );
    expect(welcome.total).toBe(2);
    expect(welcome.data).toHaveLength(2);
    expect(welcome.data.every((row) => row.type === "WELCOME_BONUS_MAD")).toBe(true);

    const emptyType = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?type=OFFER_HOLD_RELEASE",
    );
    expect(emptyType).toEqual({ data: [], page: 1, limit: 20, total: 0 });

    await expectError(
      await getAsAdmin("/api/v1/admin/ledger/transactions", "?type=NOT_A_TYPE"),
      422,
      "VALIDATION_ERROR",
    );

    const userReference = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?reference_type=USER",
    );
    expect(userReference.total).toBe(2);
    expect(userReference.data.every((row) => row.reference_type === "USER")).toBe(true);

    const testReference = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?reference_type=TEST",
    );
    expect(testReference.total).toBe(3);
    expect(testReference.data.every((row) => row.reference_type === "TEST")).toBe(true);

    const topupReference = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?reference_type=WALLET_TOPUP",
    );
    expect(topupReference.total).toBe(1);
    expect(topupReference.data[0]?.id).toBe(fixture.transactions.topupA);

    const emptyReference = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?reference_type=NONE",
    );
    expect(emptyReference).toEqual({ data: [], page: 1, limit: 20, total: 0 });
  });

  it("paginates transactions and keeps a deterministic order", async () => {
    for (let index = 0; index < 20; index += 1) {
      const extra = createUser(harness.client, { email: `ledger-tx-extra-${index}@example.com` });
      postWelcomeBonus(harness.client, extra.id, 1_000);
    }

    const expectedIds = new Set(expectedTransactions().map((row) => row.id));
    expect(expectedIds.size).toBe(26);

    const first = await getJsonAsAdmin<TransactionPage>("/api/v1/admin/ledger/transactions");
    const second = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?page=2",
    );

    expect(first.page).toBe(1);
    expect(first.limit).toBe(20);
    expect(first.total).toBe(26);
    expect(first.data).toHaveLength(20);
    expect(second.page).toBe(2);
    expect(second.limit).toBe(20);
    expect(second.total).toBe(26);
    expect(second.data).toHaveLength(6);

    const concatenated = [...first.data, ...second.data];
    expect(new Set(concatenated.map((row) => row.id))).toEqual(expectedIds);

    const timestamps = concatenated.map((row) => row.created_at);
    expect(timestamps).toEqual([...timestamps].sort((left, right) => right - left));

    const repeated = await getJsonAsAdmin<TransactionPage>("/api/v1/admin/ledger/transactions");
    expect(repeated.data.map((row) => row.id)).toEqual(first.data.map((row) => row.id));

    const beyond = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?page=3",
    );
    expect(beyond).toEqual({ data: [], page: 3, limit: 20, total: 26 });

    const maximum = await getJsonAsAdmin<TransactionPage>(
      "/api/v1/admin/ledger/transactions",
      "?limit=50",
    );
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(26);
  });
});

describe("admin ledger transaction detail", () => {
  it("returns the transaction and all zero-summing entries", async () => {
    const response = await getAsAdmin(
      `/api/v1/admin/ledger/transactions/${fixture.transactions.buyA}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as DetailResponse;

    const expectedTransaction = expectedTransactions().find(
      (row) => row.id === fixture.transactions.buyA,
    );
    expect(body.data.transaction).toEqual(expectedTransaction);
    expect(Object.keys(body.data.transaction).sort()).toEqual(TRANSACTION_KEYS);

    const expected = expectedEntries(fixture.transactions.buyA);
    expect(body.data.entries).toHaveLength(5);
    expect(body.data.entries.reduce((total, entry) => total + entry.amount, 0)).toBe(0);
    for (const entry of body.data.entries) {
      expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
      expect(expected).toContainEqual(entry);
    }
    expect(new Set(body.data.entries.map((entry) => entry.id))).toEqual(
      new Set(expected.map((entry) => entry.id)),
    );
  });

  it("returns 404 for an unknown transaction id", async () => {
    await expectError(
      await getAsAdmin(`/api/v1/admin/ledger/transactions/${randomUUID()}`),
      404,
      "NOT_FOUND",
    );
  });
});

describe("admin ledger is read-only", () => {
  it("does not register POST, PATCH, or DELETE for ledger paths", async () => {
    const before = {
      accounts: countRows(harness.client, "ledger_accounts"),
      transactions: countRows(harness.client, "ledger_transactions"),
      entries: countRows(harness.client, "ledger_entries"),
    };
    const paths = [
      "/api/v1/admin/ledger/accounts",
      "/api/v1/admin/ledger/transactions",
      `/api/v1/admin/ledger/transactions/${fixture.transactions.buyA}`,
    ];

    for (const path of paths) {
      for (const method of ["POST", "PATCH", "DELETE"]) {
        await expectError(
          await request(harness.app, path, {
            method,
            cookies: fixture.adminSession.cookies,
            csrf: fixture.adminSession.csrfToken,
            json: {},
          }),
          404,
          "NOT_FOUND",
        );
      }
    }

    expect({
      accounts: countRows(harness.client, "ledger_accounts"),
      transactions: countRows(harness.client, "ledger_transactions"),
      entries: countRows(harness.client, "ledger_entries"),
    }).toEqual(before);
  });
});

describe("user wallet endpoints", () => {
  it("never expose admin ledger internals", async () => {
    const session = createAuthSession(harness, fixture.userA);

    const transactions = await request(harness.app, "/api/v1/wallet/transactions", {
      cookies: session.cookies,
    });
    expect(transactions.status).toBe(200);
    const transactionBody = (await transactions.json()) as {
      data: Array<Record<string, unknown>>;
    };
    for (const row of transactionBody.data) {
      for (const hidden of ["account_id", "owner_type", "owner_id", "kind"]) {
        expect(row).not.toHaveProperty(hidden);
      }
    }

    const wallet = await request(harness.app, "/api/v1/wallet", { cookies: session.cookies });
    expect(wallet.status).toBe(200);
    const walletBody = (await wallet.json()) as { data: Record<string, unknown> };
    expect(Object.keys(walletBody.data).sort()).toEqual([
      "am_available",
      "am_escrow",
      "am_held",
      "am_rate",
      "currency",
      "mad_available",
    ]);
  });
});
