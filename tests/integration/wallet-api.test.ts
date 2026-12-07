import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWalletService } from "../../src/services/wallet.service.js";
import {
  countRows,
  createAuthSession,
  createKycUser,
  createListing,
  createOrder,
  createTestHttpApp,
  type OrderStatus,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  type LedgerLineView,
  ledgerLinesForTransaction,
  ledgerTransactionType,
  postBuyAmSetup,
  postOfferHold,
  postOfferHoldRelease,
  postUnmatchedPlatformEscrow,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M3-01/M3-02/M3-03 fixed wallet contract (manager-defined, docs/API.md §4):
// - GET /api/v1/wallet (KYC) returns integer minor-unit balances plus am_escrow.
// - am_escrow is the sum of total_am for the user's buy-side orders in FUNDED,
//   SHIPPED, DELIVERED, or DISPUTED; it is computed from orders, not the ledger.
// - Top-up is KYC + idempotent: 100..1_000_000 minor units inclusive, no fee.
// - Buy AM is KYC + idempotent: 1:1, 1 AM fee, minimum 2 MAD, exact five-line ledger.
// - Sell AM is KYC + idempotent: 1:1, 1 AM fee, minimum 2 AM, exact five-line ledger.
// - Insufficient MAD/AM is 409 INSUFFICIENT_FUNDS with no ledger change.
// - All three money actions share the WALLET_CONVERSION limit of 10 per minute per user.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions/CSRF/rate limiting, and a controlled clock. No domain, service, or database mock.

const TOPUP_MIN = 100;
const TOPUP_MAX = 1_000_000;
const FEE_AM = 100;
const WELCOME_BONUS = 100_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type WalletSummary = {
  data: {
    mad_available: number;
    am_available: number;
    am_held: number;
    am_escrow: number;
    currency: string;
    am_rate: string;
  };
};

type TopupResponse = {
  data: { mad_available: number; transaction_id: string };
};

type BuyResponse = {
  data: {
    am_credited: number;
    fee_am: number;
    am_available: number;
    mad_available: number;
    transaction_id: string;
  };
};

type SellResponse = {
  data: {
    mad_credited: number;
    fee_am: number;
    am_available: number;
    mad_available: number;
    transaction_id: string;
  };
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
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
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

function idempotencyKey(): string {
  return harness.crypto.randomUuid();
}

function kycSession(): { user: UserRow; session: ReturnType<typeof createAuthSession> } {
  const user = createKycUser(harness.client);
  return { user, session: createAuthSession(harness, user) };
}

async function getWallet(cookies: Record<string, string>): Promise<WalletSummary> {
  const response = await request(harness.app, "/api/v1/wallet", { cookies });
  expect(response.status).toBe(200);
  return (await response.json()) as WalletSummary;
}

async function postTopup(
  session: ReturnType<typeof createAuthSession>,
  amountMad: unknown,
  key = idempotencyKey(),
) {
  return request(harness.app, "/api/v1/wallet/topup", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key },
    json: { amount_mad: amountMad },
  });
}

async function postBuyAm(
  session: ReturnType<typeof createAuthSession>,
  amountMad: unknown,
  key = idempotencyKey(),
) {
  return request(harness.app, "/api/v1/wallet/buy-am", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key },
    json: { amount_mad: amountMad },
  });
}

async function postSellAm(
  session: ReturnType<typeof createAuthSession>,
  amountAm: unknown,
  key = idempotencyKey(),
) {
  return request(harness.app, "/api/v1/wallet/sell-am", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key },
    json: { amount_am: amountAm },
  });
}

function canonicalLines(lines: Array<Omit<LedgerLineView, "id">>) {
  return lines
    .map((line) => ({
      ownerType: line.ownerType,
      ownerId: line.ownerId,
      accountKind: line.accountKind,
      currency: line.currency,
      amount: line.amount,
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function expectLines(transactionId: string, expected: Array<Omit<LedgerLineView, "id">>): void {
  const actual = canonicalLines(ledgerLinesForTransaction(harness.client, transactionId));
  expect(actual).toEqual(canonicalLines(expected));
}

function orderFor(buyer: UserRow, status: OrderStatus, seller: UserRow): { totalAm: number } {
  const listing = createListing(harness.client, { seller });
  return createOrder(harness.client, { listing, buyer, status });
}

describe("wallet summary", () => {
  it("returns the welcome bonus balance in integer minor units", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);

    const body = await getWallet(session.cookies);

    expect(body).toEqual({
      data: {
        mad_available: WELCOME_BONUS,
        am_available: 0,
        am_held: 0,
        am_escrow: 0,
        currency: "MAD",
        am_rate: "1 AM = 1 MAD",
      },
    });
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: WELCOME_BONUS,
      amAvailable: 0,
      amHeld: 0,
    });
  });

  it("reflects an offer hold and its release", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    postOfferHold(harness.client, user.id, 30_000);

    const held = await getWallet(session.cookies);
    expect(held.data).toMatchObject({
      mad_available: 50_000,
      am_available: 19_900,
      am_held: 30_000,
      am_escrow: 0,
    });

    postOfferHoldRelease(harness.client, user.id, 30_000);
    const released = await getWallet(session.cookies);
    expect(released.data).toMatchObject({
      mad_available: 50_000,
      am_available: 49_900,
      am_held: 0,
      am_escrow: 0,
    });
  });

  it("computes am_escrow from active buy-side orders only", async () => {
    const buyer = createKycUser(harness.client, { email: "escrow-buyer@example.com" });
    const seller = createKycUser(harness.client, { email: "escrow-seller@example.com" });
    const session = createAuthSession(harness, buyer);

    let expected = 0;
    for (const status of ["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"] as const) {
      const order = orderFor(buyer, status, seller);
      expected += order.totalAm;
    }
    orderFor(buyer, "CANCELLED", seller);
    orderFor(buyer, "COMPLETED", seller);

    // The buyer is the seller on this active order; it must not count as buyer-side escrow.
    const sellerListing = createListing(harness.client, { seller: buyer });
    createOrder(harness.client, {
      listing: sellerListing,
      buyer: seller,
      status: "FUNDED",
    });

    // This ledger balance is not backed by an order; am_escrow must ignore it.
    postUnmatchedPlatformEscrow(harness.client, 75_000);

    const body = await getWallet(session.cookies);
    expect(body.data.am_escrow).toBe(expected);
  });
});

describe("wallet service ledger error propagation", () => {
  it("rethrows a non-funds ledger validation error without a partial ledger change", () => {
    const { user } = kycSession();
    const wallet = createWalletService(harness.client);

    // A 1 MAD buy would credit 0 AM; the ledger rejects the zero line before any insert.
    expect(() => wallet.buyAm(user.id, 100)).toThrow(/Invalid posting amount/);
    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: 0,
      amAvailable: 0,
      amHeld: 0,
    });
  });
});

describe("wallet top-up", () => {
  it("credits fake MAD with no fee and the exact ledger posting", async () => {
    const { user, session } = kycSession();
    const key = idempotencyKey();

    const response = await postTopup(session, 100_000, key);
    expect(response.status).toBe(201);
    const body = (await response.json()) as TopupResponse;
    expect(body.data).toMatchObject({
      mad_available: 100_000,
      transaction_id: expect.stringMatching(UUID_RE),
    });

    expect(ledgerTransactionType(harness.client, body.data.transaction_id)).toBe("DEMO_TOPUP_MAD");
    expectLines(body.data.transaction_id, [
      {
        ownerType: "USER",
        ownerId: user.id,
        accountKind: "USER_MAD",
        currency: "MAD",
        amount: 100_000,
      },
      {
        ownerType: "SYSTEM",
        ownerId: "SYSTEM",
        accountKind: "SYSTEM_MAD",
        currency: "MAD",
        amount: -100_000,
      },
    ]);
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: 100_000,
      amAvailable: 0,
      amHeld: 0,
    });
    // No fee: no platform revenue entry exists for this transaction.
    const lines = ledgerLinesForTransaction(harness.client, body.data.transaction_id);
    expect(lines).toHaveLength(2);
    expect(lines.some((line) => line.accountKind === "PLATFORM_AM_REVENUE")).toBe(false);
  });

  it("accepts the inclusive bounds and rejects out-of-range or non-integer amounts", async () => {
    const { user, session } = kycSession();

    harness.rateLimiter.reset();
    const minimum = await postTopup(session, TOPUP_MIN);
    expect(minimum.status).toBe(201);
    expect((await minimum.json()) as TopupResponse).toMatchObject({
      data: { mad_available: TOPUP_MIN },
    });

    harness.rateLimiter.reset();
    const maximum = await postTopup(session, TOPUP_MAX);
    expect(maximum.status).toBe(201);
    expect((await maximum.json()) as TopupResponse).toMatchObject({
      data: { mad_available: TOPUP_MIN + TOPUP_MAX },
    });

    const balanceAfterAccepted = getWalletBalances(harness.client, user.id).mad;
    const ledgerAfterAccepted = countRows(harness.client, "ledger_transactions");
    for (const invalid of [99, 0, -100, TOPUP_MAX + 1]) {
      harness.rateLimiter.reset();
      const response = await postTopup(session, invalid);
      await expectError(response, 422, "VALIDATION_ERROR");
    }

    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterAccepted);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(balanceAfterAccepted);
  });

  it("enforces the 10-per-minute WALLET_CONVERSION limit per user", async () => {
    const { user, session } = kycSession();

    for (let index = 0; index < 10; index += 1) {
      const response = await postTopup(session, 100);
      expect(response.status).toBe(201);
    }
    expect(getWalletBalances(harness.client, user.id).mad).toBe(1_000);

    const limited = await postTopup(session, 100);
    await expectError(limited, 429, "RATE_LIMITED");
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);

    // The same WALLET_CONVERSION action is shared by top-up and conversion.
    const limitedBuy = await postBuyAm(session, 1_000);
    await expectError(limitedBuy, 429, "RATE_LIMITED");
    expect(countRows(harness.client, "ledger_transactions")).toBe(10);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(1_000);
  });

  it("rejects unreadable JSON and invalid amount types without a side effect", async () => {
    const { user, session } = kycSession();
    const key = idempotencyKey();

    const malformed = await request(harness.app, "/api/v1/wallet/topup", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      headers: { "Idempotency-Key": key },
      raw: "{",
    });
    await expectError(malformed, 400, "MALFORMED_REQUEST");

    for (const invalid of ["100", 100.5, null, true, {}]) {
      harness.rateLimiter.reset();
      const response = await request(harness.app, "/api/v1/wallet/topup", {
        cookies: session.cookies,
        csrf: session.csrfToken,
        headers: { "Idempotency-Key": idempotencyKey() },
        json: { amount_mad: invalid },
      });
      await expectError(response, 422, "VALIDATION_ERROR");
    }

    expect(countRows(harness.client, "ledger_transactions")).toBe(0);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(0);
  });
});

describe("buy AM", () => {
  it("converts 1:1, keeps the 1 AM fee, and writes the exact five-line ledger", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    harness.rateLimiter.reset();

    const response = await postBuyAm(session, 50_000);
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyResponse;
    expect(body.data).toMatchObject({
      am_credited: 49_900,
      fee_am: FEE_AM,
      am_available: 49_900,
      mad_available: 50_000,
      transaction_id: expect.stringMatching(UUID_RE),
    });

    expect(ledgerTransactionType(harness.client, body.data.transaction_id)).toBe("BUY_AM");
    expectLines(body.data.transaction_id, [
      {
        ownerType: "USER",
        ownerId: user.id,
        accountKind: "USER_MAD",
        currency: "MAD",
        amount: -50_000,
      },
      {
        ownerType: "SYSTEM",
        ownerId: "SYSTEM",
        accountKind: "SYSTEM_MAD",
        currency: "MAD",
        amount: 50_000,
      },
      {
        ownerType: "USER",
        ownerId: user.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: 49_900,
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_REVENUE",
        currency: "AM",
        amount: 100,
      },
      {
        ownerType: "SYSTEM",
        ownerId: "SYSTEM",
        accountKind: "SYSTEM_AM",
        currency: "AM",
        amount: -50_000,
      },
    ]);
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: 50_000,
      amAvailable: 49_900,
      amHeld: 0,
    });
  });

  it("accepts the exact 2 MAD minimum", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    harness.rateLimiter.reset();

    const response = await postBuyAm(session, 200);
    expect(response.status).toBe(201);
    expect((await response.json()) as BuyResponse).toMatchObject({
      data: {
        am_credited: 100,
        fee_am: FEE_AM,
        am_available: 100,
        mad_available: WELCOME_BONUS - 200,
      },
    });
  });

  it("rejects a below-minimum amount and insufficient MAD without changing the ledger", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    const before = getWalletBalances(harness.client, user.id);

    harness.rateLimiter.reset();
    await expectError(await postBuyAm(session, 199), 422, "VALIDATION_ERROR");

    harness.rateLimiter.reset();
    await expectError(await postBuyAm(session, 100_001), 409, "INSUFFICIENT_FUNDS");

    expect(countRows(harness.client, "ledger_transactions")).toBe(1);
    expect(getWalletBalances(harness.client, user.id)).toEqual(before);
  });
});

describe("sell AM", () => {
  it("converts 1:1, keeps the 1 AM fee, and writes the exact five-line ledger", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    harness.rateLimiter.reset();

    const response = await postSellAm(session, 10_000);
    expect(response.status).toBe(201);
    const body = (await response.json()) as SellResponse;
    expect(body.data).toMatchObject({
      mad_credited: 9_900,
      fee_am: FEE_AM,
      am_available: 39_900,
      mad_available: 59_900,
      transaction_id: expect.stringMatching(UUID_RE),
    });

    expect(ledgerTransactionType(harness.client, body.data.transaction_id)).toBe("SELL_AM");
    expectLines(body.data.transaction_id, [
      {
        ownerType: "USER",
        ownerId: user.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: -10_000,
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_REVENUE",
        currency: "AM",
        amount: 100,
      },
      {
        ownerType: "SYSTEM",
        ownerId: "SYSTEM",
        accountKind: "SYSTEM_AM",
        currency: "AM",
        amount: 9_900,
      },
      {
        ownerType: "USER",
        ownerId: user.id,
        accountKind: "USER_MAD",
        currency: "MAD",
        amount: 9_900,
      },
      {
        ownerType: "SYSTEM",
        ownerId: "SYSTEM",
        accountKind: "SYSTEM_MAD",
        currency: "MAD",
        amount: -9_900,
      },
    ]);
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: 59_900,
      amAvailable: 39_900,
      amHeld: 0,
    });
  });

  it("accepts the exact 2 AM minimum", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    harness.rateLimiter.reset();

    const response = await postSellAm(session, 200);
    expect(response.status).toBe(201);
    expect((await response.json()) as SellResponse).toMatchObject({
      data: {
        mad_credited: 100,
        fee_am: FEE_AM,
        am_available: 49_700,
        mad_available: 50_100,
      },
    });
  });

  it("rejects a below-minimum amount and insufficient AM without changing the ledger", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    const before = getWalletBalances(harness.client, user.id);

    harness.rateLimiter.reset();
    await expectError(await postSellAm(session, 199), 422, "VALIDATION_ERROR");

    harness.rateLimiter.reset();
    await expectError(await postSellAm(session, 50_000), 409, "INSUFFICIENT_FUNDS");

    expect(countRows(harness.client, "ledger_transactions")).toBe(2);
    expect(getWalletBalances(harness.client, user.id)).toEqual(before);
  });

  it("rejects invalid amount types", async () => {
    const { user, session } = kycSession();
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);

    for (const invalid of ["100", 100.5, null, true]) {
      harness.rateLimiter.reset();
      const response = await request(harness.app, "/api/v1/wallet/sell-am", {
        cookies: session.cookies,
        csrf: session.csrfToken,
        headers: { "Idempotency-Key": idempotencyKey() },
        json: { amount_am: invalid },
      });
      await expectError(response, 422, "VALIDATION_ERROR");
    }

    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: 50_000,
      amAvailable: 49_900,
      amHeld: 0,
    });
  });
});
