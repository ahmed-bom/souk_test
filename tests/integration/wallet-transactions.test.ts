import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRANSACTION_TYPES } from "../../src/domain/ledger.js";
import {
  type AuthSessionCookies,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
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
  type UserLedgerEntryRow,
  userLedgerEntries,
} from "../helpers/wallet.js";

// M3-01 fixed transaction-history contract (manager-defined, docs/API.md §4):
// - GET /api/v1/wallet/transactions requires a valid session (unverified allowed).
// - One row per ledger entry touching the current user's USER_MAD, USER_AM_AVAILABLE,
//   or USER_AM_HELD accounts. Platform and system entries never appear.
// - Newest first; page/limit default 1/20, limit max 50; total is returned.
// - type filters by a valid ledger transaction type; invalid type -> 422 VALIDATION_ERROR.
// - Rows expose id, transaction_id, type, description, signed amount, currency, created_at.
//
// Tests use the real app, real ledger, real temporary SQLite, real sessions/CSRF, and a
// controlled clock. No domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type TransactionRow = {
  id: string;
  transaction_id: string;
  type: string;
  description: string | null;
  amount: number;
  currency: "MAD" | "AM";
  created_at: number;
};

type TransactionList = {
  data: TransactionRow[];
  page: number;
  limit: number;
  total: number;
};

type Fixture = {
  user: UserRow;
  other: UserRow;
  session: AuthSessionCookies;
  otherSession: AuthSessionCookies;
  expected: UserLedgerEntryRow[];
  otherExpected: UserLedgerEntryRow[];
};

const EXPECTED_ROW_KEYS = [
  "amount",
  "created_at",
  "currency",
  "description",
  "id",
  "transaction_id",
  "type",
].sort();

let harness: TestHttpApp;
let fixture: Fixture;

beforeEach(() => {
  harness = createTestHttpApp();

  const user = createKycUser(harness.client, { email: "history-user@example.com" });
  const other = createKycUser(harness.client, { email: "other-history@example.com" });
  const session = createAuthSession(harness, user);
  const otherSession = createAuthSession(harness, other);

  postWelcomeBonus(harness.client, user.id, 100_000);
  postBuyAmSetup(harness.client, user.id, 50_000);
  postSellAmSetup(harness.client, user.id, 10_000);
  postOfferHold(harness.client, user.id, 5_000);
  postWelcomeBonus(harness.client, other.id, 70_000);

  fixture = {
    user,
    other,
    session,
    otherSession,
    expected: userLedgerEntries(harness.client, user.id),
    otherExpected: userLedgerEntries(harness.client, other.id),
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
  return body;
}

async function getTransactions(
  cookies: Record<string, string>,
  query = "",
): Promise<TransactionList> {
  const response = await request(harness.app, `/api/v1/wallet/transactions${query}`, {
    cookies,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as TransactionList;
}

function byId(rows: TransactionRow[]): Map<string, TransactionRow> {
  return new Map(rows.map((row) => [row.id, row]));
}

describe("wallet transaction history", () => {
  it("returns one row per own ledger entry, both currencies, and signed amounts", async () => {
    const body = await getTransactions(fixture.session.cookies);

    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(7);
    expect(body.data).toHaveLength(7);

    const expectedIds = new Set(fixture.expected.map((entry) => entry.id));
    const rows = byId(body.data);
    expect(rows.size).toBe(expectedIds.size);
    expect(new Set(rows.keys())).toEqual(expectedIds);

    const currencies = new Set(body.data.map((row) => row.currency));
    expect(currencies).toEqual(new Set(["MAD", "AM"]));
    expect(body.data.some((row) => row.amount < 0)).toBe(true);
    expect(body.data.some((row) => row.amount > 0)).toBe(true);

    for (const row of body.data) {
      const expected = fixture.expected.find((entry) => entry.id === row.id);
      if (expected === undefined) {
        throw new Error(`Unexpected ledger entry ${row.id}`);
      }
      expect(Object.keys(row).sort()).toEqual(EXPECTED_ROW_KEYS);
      expect(row.transaction_id).toBe(expected.transactionId);
      expect(row.type).toBe(expected.type);
      expect(row.description).toBe(expected.description);
      expect(row.amount).toBe(expected.amount);
      expect(row.currency).toBe(expected.currency);
      expect(row.created_at).toBe(expected.createdAt);
      expect(row.transaction_id).toMatch(UUID_RE);
      expect(TRANSACTION_TYPES).toContain(row.type);
    }
  });

  it("filters by transaction type and rejects an invalid type", async () => {
    const buy = await getTransactions(fixture.session.cookies, "?type=BUY_AM");
    expect(buy.total).toBe(2);
    expect(buy.data).toHaveLength(2);
    expect(buy.data.every((row) => row.type === "BUY_AM")).toBe(true);

    const welcome = await getTransactions(fixture.session.cookies, "?type=WELCOME_BONUS_MAD");
    expect(welcome.total).toBe(1);
    expect(welcome.data).toHaveLength(1);
    expect(welcome.data[0]?.type).toBe("WELCOME_BONUS_MAD");

    const hold = await getTransactions(fixture.session.cookies, "?type=OFFER_HOLD");
    expect(hold.total).toBe(2);
    expect(hold.data).toHaveLength(2);
    expect(hold.data.every((row) => row.type === "OFFER_HOLD")).toBe(true);

    const invalid = await request(harness.app, "/api/v1/wallet/transactions?type=NOT_A_TYPE", {
      cookies: fixture.session.cookies,
    });
    await expectError(invalid, 422, "VALIDATION_ERROR");
  });

  it("paginates newest first and reports the total", async () => {
    const defaults = await getTransactions(fixture.session.cookies);
    expect(defaults.page).toBe(1);
    expect(defaults.limit).toBe(20);
    expect(defaults.total).toBe(7);

    const pageOne = await getTransactions(fixture.session.cookies, "?page=1&limit=3");
    const pageTwo = await getTransactions(fixture.session.cookies, "?page=2&limit=3");
    const pageThree = await getTransactions(fixture.session.cookies, "?page=3&limit=3");

    expect(pageOne.page).toBe(1);
    expect(pageOne.limit).toBe(3);
    expect(pageOne.total).toBe(7);
    expect(pageOne.data).toHaveLength(3);

    expect(pageTwo.page).toBe(2);
    expect(pageTwo.limit).toBe(3);
    expect(pageTwo.total).toBe(7);
    expect(pageTwo.data).toHaveLength(3);

    expect(pageThree.page).toBe(3);
    expect(pageThree.limit).toBe(3);
    expect(pageThree.total).toBe(7);
    expect(pageThree.data).toHaveLength(1);

    const concatenated = [...pageOne.data, ...pageTwo.data, ...pageThree.data];
    expect(new Set(concatenated.map((row) => row.id))).toEqual(
      new Set(fixture.expected.map((entry) => entry.id)),
    );

    const timestamps = concatenated.map((row) => row.created_at);
    expect(timestamps).toEqual([...timestamps].sort((left, right) => right - left));
  });

  it("hides another user's entries and every platform/system entry", async () => {
    const body = await getTransactions(fixture.session.cookies);
    const ids = new Set(body.data.map((row) => row.id));

    for (const entry of fixture.otherExpected) {
      expect(ids.has(entry.id)).toBe(false);
    }

    const otherBody = await getTransactions(fixture.otherSession.cookies);
    expect(otherBody.total).toBe(1);
    expect(otherBody.data).toHaveLength(1);
    expect(otherBody.data[0]?.id).toBe(fixture.otherExpected[0]?.id);
    expect(ids.has(otherBody.data[0]?.id ?? "")).toBe(false);

    // The own-entry set is the exact expected set, so no platform or system entry leaked.
    expect(new Set(body.data.map((row) => row.id))).toEqual(
      new Set(fixture.expected.map((entry) => entry.id)),
    );
  });
});
