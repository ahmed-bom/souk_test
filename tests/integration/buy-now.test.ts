import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ledgerEntries,
  ledgerTransactions,
  listings,
  offers,
  orders,
} from "../../src/db/schema.js";
import { addBusinessDays } from "../../src/domain/business-days.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  PLATFORM_AM_ESCROW,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-06 Buy Now contract (manager-defined, PLAN.md §3 D-10–D-12, D-26;
// §4.2–§4.4, §5.2–§5.5, §5.7, §6.3, §8.1, §8.3; docs/API.md §1.4–§1.6, §7, §8):
// - POST /api/v1/listings/:id/buy-now is KYC + verified, CSRF-protected, rate
//   limited at 5/minute per user, and requires a UUID Idempotency-Key. No body.
// - The listing must be ACTIVE and not past expires_at; every other state is
//   CONFLICT and an unknown id is NOT_FOUND. The seller cannot buy their own
//   listing (FORBIDDEN).
// - The buyer must hold at least ask + shipping + 1 AM; otherwise
//   INSUFFICIENT_FUNDS with no order, listing change, ledger row, or stored key.
// - One balanced BUY_NOW_ESCROW transaction (referenceType LISTING, referenceId
//   listing id) posts buyer available -(ask + shipping + 100), platform escrow
//   +(ask + shipping), and platform revenue +100.
// - One FUNDED order is inserted with offer_id null, item_price_am = current ask,
//   shipping_am = listing shipping, total_am = ask + shipping, fee_am = 100,
//   status "funded", ship_by_at = addBusinessDays(now, 3), created_at = now.
//   No shipping address exists or is returned.
// - The listing becomes SOLD with sold_at = now. Every other pending buyer offer
//   and pending seller counter on the listing becomes CANCELLED with responded_at
//   = now, one full hold release (buyer row: amount + shipping; counter row:
//   parent amount + shipping, parent stays COUNTERED), and one exact 100 credit.
//   This includes the Buy Now buyer's own pending offer.
// - Response 201 { data: { order } }. Replaying the same key returns the stored
//   response with no second movement; a new key after the sale is CONFLICT.
// - The 6th Buy Now in a minute by one user is 429 RATE_LIMITED with Retry-After;
//   another buyer is not limited.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger,
// real sessions/CSRF, the real sweep, and the injected clock. Offers and counters
// are created through the real M5-01/M5-04 routes. No domain, service, or database
// mock. Notifications are M7-01 and are not asserted.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const BUY_NOW_FEE = 1 * AM;
const TOTAL_COST = ASK + SHIPPING + BUY_NOW_FEE;
const CANCELLED_CREDIT = 1 * AM;
const OFFER_AMOUNT = 40_000;
const COUNTER_AMOUNT = 46_000;
const DAY_MS = 86_400_000;

const ORDER_KEYS = [
  "buyer_id",
  "created_at",
  "fee_am",
  "id",
  "item_price_am",
  "listing_id",
  "offer_id",
  "seller_id",
  "ship_by_at",
  "shipping_am",
  "status",
  "total_am",
].sort();

const NON_ACTIVE_STATUSES = ["PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const;

type OrderDto = {
  id: string;
  listing_id: string;
  offer_id: string | null;
  buyer_id: string;
  seller_id: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: string;
  ship_by_at: number;
  created_at: number;
};

type BuyNowBody = {
  data: { order: OrderDto };
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type LedgerTransactionRow = typeof ledgerTransactions.$inferSelect;
type LedgerLine = ReturnType<typeof ledgerLinesForTransaction>[number];
type Balances = ReturnType<typeof getWalletBalances>;

type LedgerSnapshot = {
  transactions: number;
  entries: number;
};

type FailureSnapshot = {
  listing: ListingRow;
  orders: number;
  offers: number;
  ledger: LedgerSnapshot;
  idempotency: number;
  escrow: number;
  buyerBalances: Balances;
  sellerBalances: Balances;
};

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "buy-now-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "buy-now-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
});

afterEach(() => {
  harness.cleanup();
});

function fundAm(user: UserRow, availableAm: number): void {
  if (!Number.isSafeInteger(availableAm) || availableAm < 0) {
    throw new RangeError("availableAm must be a non-negative safe integer");
  }
  if (availableAm === 0) {
    return;
  }
  if (availableAm > 99_900) {
    throw new RangeError("fundAm keeps the helper below the 100,000 MAD welcome bonus");
  }
  postWelcomeBonus(harness.client, user.id, 100_000);
  postBuyAmSetup(harness.client, user.id, availableAm + AM);
}

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
    ...overrides,
  });
}

function readListing(id: string): ListingRow {
  const row = harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${id} to exist`);
  }
  return row;
}

function readOffer(id: string): OfferRow {
  const row = harness.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${id} to exist`);
  }
  return row;
}

function readOrder(id: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected order ${id} to exist`);
  }
  return row;
}

function balances(userId: string): Balances {
  return getWalletBalances(harness.client, userId);
}

function platformEscrowBalance(): number {
  return createLedgerService(harness.client).getBalance(PLATFORM_AM_ESCROW);
}

function ledgerSnapshot(): LedgerSnapshot {
  return {
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
  };
}

function failureSnapshot(listingId: string): FailureSnapshot {
  return {
    listing: readListing(listingId),
    orders: countRows(harness.client, "orders"),
    offers: countRows(harness.client, "offers"),
    ledger: ledgerSnapshot(),
    idempotency: countRows(harness.client, "idempotency_keys"),
    escrow: platformEscrowBalance(),
    buyerBalances: balances(buyer.id),
    sellerBalances: balances(seller.id),
  };
}

function transactionsFor(referenceId: string): LedgerTransactionRow[] {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, referenceId))
    .all();
}

const SETTLEMENT_TYPES = new Set(["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);

function settlementTransactions(referenceId: string): LedgerTransactionRow[] {
  return transactionsFor(referenceId).filter((transaction) =>
    SETTLEMENT_TYPES.has(transaction.type),
  );
}

function expectSettlementTypes(referenceId: string, types: readonly string[]): void {
  expect(
    settlementTransactions(referenceId)
      .map((transaction) => transaction.type)
      .sort(),
  ).toEqual([...types].sort());
}

function expectLine(
  lines: readonly LedgerLine[],
  expected: {
    ownerType: string;
    ownerId: string;
    accountKind: string;
    currency: string;
    amount: number;
  },
): void {
  expect(lines).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
}

function expectBalanced(lines: readonly LedgerLine[]): void {
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

function expectHoldRelease(referenceId: string, buyerId: string, amount: number): void {
  const transactions = settlementTransactions(referenceId).filter(
    (transaction) => transaction.type === "OFFER_HOLD_RELEASE",
  );
  expect(transactions).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error("expected an OFFER_HOLD_RELEASE transaction");
  }
  expect(transaction.referenceType).toBe("OFFER");
  expect(transaction.referenceId).toBe(referenceId);

  const lines = ledgerLinesForTransaction(harness.client, transaction.id);
  expect(lines).toHaveLength(2);
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount,
  });
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_HELD",
    currency: "AM",
    amount: -amount,
  });
  expectBalanced(lines);
}

function expectFeeCredit(referenceId: string, buyerId: string, amount: number): void {
  const transactions = settlementTransactions(referenceId).filter(
    (transaction) => transaction.type === "FEE_CREDIT",
  );
  expect(transactions).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error("expected a FEE_CREDIT transaction");
  }
  expect(transaction.referenceType).toBe("OFFER");
  expect(transaction.referenceId).toBe(referenceId);

  const lines = ledgerLinesForTransaction(harness.client, transaction.id);
  expect(lines).toHaveLength(2);
  expectLine(lines, {
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_REVENUE",
    currency: "AM",
    amount: -amount,
  });
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount,
  });
  expectBalanced(lines);
}

function expectBuyNowEscrow(referenceId: string, buyerId: string): void {
  const transactions = transactionsFor(referenceId).filter(
    (transaction) => transaction.type === "BUY_NOW_ESCROW",
  );
  expect(transactions).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error("expected a BUY_NOW_ESCROW transaction");
  }
  expect(transaction.referenceType).toBe("LISTING");
  expect(transaction.referenceId).toBe(referenceId);

  const lines = ledgerLinesForTransaction(harness.client, transaction.id);
  expect(lines).toHaveLength(3);
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount: -TOTAL_COST,
  });
  expectLine(lines, {
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_ESCROW",
    currency: "AM",
    amount: ASK + SHIPPING,
  });
  expectLine(lines, {
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_REVENUE",
    currency: "AM",
    amount: BUY_NOW_FEE,
  });
  expectBalanced(lines);
}

function expectedOrder(row: OrderRow): OrderDto {
  return {
    id: row.id,
    listing_id: row.listingId,
    offer_id: row.offerId,
    buyer_id: row.buyerId,
    seller_id: row.sellerId,
    item_price_am: row.itemPriceAm,
    shipping_am: row.shippingAm,
    total_am: row.totalAm,
    fee_am: row.feeAm,
    status: row.status.toLowerCase(),
    ship_by_at: row.shipByAt,
    created_at: row.createdAt,
  };
}

function expectAllTransactionsBalanced(): void {
  const rows = harness.client.db
    .select({
      transactionId: ledgerEntries.transactionId,
      total: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`,
    })
    .from(ledgerEntries)
    .groupBy(ledgerEntries.transactionId)
    .all();
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.total, `ledger transaction ${row.transactionId} must sum to zero`).toBe(0);
  }
  expect(rows.reduce((sum, row) => sum + row.total, 0)).toBe(0);
}

const OPEN_ORDER_STATUSES = new Set(["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"]);

function expectEscrowMatchesOpenOrders(): void {
  const openTotal = harness.client.db
    .select()
    .from(orders)
    .all()
    .filter((order) => OPEN_ORDER_STATUSES.has(order.status))
    .reduce((sum, order) => sum + order.totalAm, 0);
  expect(platformEscrowBalance()).toBe(openTotal);
}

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

async function postBuyNow(
  listingId: string,
  key: string | null = harness.crypto.randomUuid(),
  session: AuthSessionCookies = buyerSession,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers,
  });
}

async function createOfferThroughApi(
  listingId: string,
  amountAm = OFFER_AMOUNT,
  session: AuthSessionCookies = buyerSession,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function createCounterThroughApi(
  offerId: string,
  amountAm = COUNTER_AMOUNT,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

describe("POST /api/v1/listings/:id/buy-now happy path", () => {
  it("charges 1 AM, escrows ask + shipping, creates one funded order, and sells the listing", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const listingBefore = readListing(listing.id);
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postBuyNow(listing.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(Object.keys(body.data).sort()).toEqual(["order"]);
    expect(Object.keys(body.data.order).sort()).toEqual(ORDER_KEYS);
    expect(body.data.order.id).toMatch(UUID_RE);
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: null,
      buyer_id: buyer.id,
      seller_id: seller.id,
      item_price_am: ASK,
      shipping_am: SHIPPING,
      total_am: ASK + SHIPPING,
      fee_am: BUY_NOW_FEE,
      status: "funded",
      ship_by_at: addBusinessDays(now, 3),
      created_at: now,
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("address");
    expect(serialized).not.toContain("adresse");

    const order = readOrder(body.data.order.id);
    expect(body.data.order).toEqual(expectedOrder(order));
    expect(order).toMatchObject({
      listingId: listing.id,
      offerId: null,
      buyerId: buyer.id,
      sellerId: seller.id,
      itemPriceAm: ASK,
      shippingAm: SHIPPING,
      totalAm: ASK + SHIPPING,
      feeAm: BUY_NOW_FEE,
      status: "FUNDED",
      shipByAt: addBusinessDays(now, 3),
      createdAt: now,
    });
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(countRows(harness.client, "offers")).toBe(0);

    const listingAfter = readListing(listing.id);
    expect(listingAfter).toMatchObject({ status: "SOLD", soldAt: now });
    expect({
      ...listingAfter,
      status: listingBefore.status,
      soldAt: listingBefore.soldAt,
      updatedAt: listingBefore.updatedAt,
    }).toEqual(listingBefore);

    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable - TOTAL_COST,
    });
    expect(balances(buyer.id).amAvailable).toBe(60_000 - TOTAL_COST);
    expect(balances(seller.id)).toEqual(sellerBefore);

    expect(transactionsFor(listing.id)).toHaveLength(1);
    expectBuyNowEscrow(listing.id, buyer.id);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 1,
      entries: ledgerBefore.entries + 3,
    });
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expect(platformEscrowBalance()).toBe(order.totalAm);
    expectEscrowMatchesOpenOrders();
    expectAllTransactionsBalanced();
  });

  it("succeeds with exactly ask + shipping + 1 AM available and leaves zero available", async () => {
    fundAm(buyer, TOTAL_COST);
    const listing = addListing();
    const now = harness.clock.now();

    const response = await postBuyNow(listing.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: null,
      item_price_am: ASK,
      shipping_am: SHIPPING,
      total_am: ASK + SHIPPING,
      fee_am: BUY_NOW_FEE,
      status: "funded",
      ship_by_at: addBusinessDays(now, 3),
      created_at: now,
    });

    expect(balances(buyer.id)).toEqual({
      mad: balances(buyer.id).mad,
      amAvailable: 0,
      amHeld: 0,
    });
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expectBuyNowEscrow(listing.id, buyer.id);
    expectEscrowMatchesOpenOrders();
    expectAllTransactionsBalanced();
  });
});

describe("POST /api/v1/listings/:id/buy-now funds", () => {
  it("returns 409 INSUFFICIENT_FUNDS one minor unit short, rolls back, and releases the key", async () => {
    fundAm(buyer, TOTAL_COST - 1);
    const listing = addListing();
    const key = harness.crypto.randomUuid();
    const before = failureSnapshot(listing.id);
    expect(before.idempotency).toBe(0);

    await expectError(await postBuyNow(listing.id, key), 409, "INSUFFICIENT_FUNDS");
    expect(failureSnapshot(listing.id)).toEqual(before);
    expect(countRows(harness.client, "idempotency_keys")).toBe(0);

    // The failed request released its key. One minor unit more is exactly enough.
    postBuyAmSetup(harness.client, buyer.id, 101);
    const afterTopUp = failureSnapshot(listing.id);
    expect(afterTopUp.buyerBalances.amAvailable).toBe(TOTAL_COST);

    const retry = await postBuyNow(listing.id, key);
    expect(retry.status).toBe(201);
    const body = (await retry.json()) as BuyNowBody;
    expect(body.data.order.fee_am).toBe(BUY_NOW_FEE);
    expect(balances(buyer.id)).toEqual({
      mad: afterTopUp.buyerBalances.mad,
      amAvailable: 0,
      amHeld: 0,
    });
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD" });
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(countRows(harness.client, "idempotency_keys")).toBe(1);
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expectAllTransactionsBalanced();
  });
});

describe("POST /api/v1/listings/:id/buy-now forbidden listings", () => {
  it.each(NON_ACTIVE_STATUSES)(
    "refuses a %s listing with 409 CONFLICT and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing({ status, expiresAt: harness.clock.now() + DAY_MS });
      const before = failureSnapshot(listing.id);
      expect(before.listing.status).toBe(status);

      await expectError(await postBuyNow(listing.id), 409, "CONFLICT");
      expect(failureSnapshot(listing.id)).toEqual(before);
      expect(countRows(harness.client, "idempotency_keys")).toBe(0);
    },
  );

  it("refuses an ACTIVE listing past expires_at with 409 CONFLICT and creates no order", async () => {
    fundAm(buyer, 60_000);
    const now = harness.clock.now();
    const listing = addListing({ status: "ACTIVE", expiresAt: now - 1 });
    const ledgerBefore = ledgerSnapshot();
    const buyerBefore = balances(buyer.id);

    await expectError(await postBuyNow(listing.id), 409, "CONFLICT");

    const listingAfter = readListing(listing.id);
    expect(listingAfter.status).toBe("EXPIRED");
    expect(listingAfter.soldAt).toBeNull();
    expect(countRows(harness.client, "orders")).toBe(0);
    expect(countRows(harness.client, "idempotency_keys")).toBe(0);
    expect(ledgerSnapshot()).toEqual(ledgerBefore);
    expect(balances(buyer.id)).toEqual(buyerBefore);
  });

  it("returns 404 NOT_FOUND for an unknown listing and no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();

    // Control: the known listing buys successfully, proving the 404 below is the
    // resource guard and not a missing route.
    const control = await postBuyNow(listing.id);
    expect(control.status).toBe(201);
    const before = failureSnapshot(listing.id);

    await expectError(await postBuyNow(harness.crypto.randomUuid()), 404, "NOT_FOUND");
    expect(failureSnapshot(listing.id)).toEqual(before);
    expect(countRows(harness.client, "idempotency_keys")).toBe(1);
  });

  it("refuses the seller buying their own listing with 403 FORBIDDEN and no side effects", async () => {
    fundAm(seller, 60_000);
    const listing = addListing();
    const before = failureSnapshot(listing.id);

    await expectError(
      await postBuyNow(listing.id, harness.crypto.randomUuid(), sellerSession),
      403,
      "FORBIDDEN",
    );
    expect(failureSnapshot(listing.id)).toEqual(before);
    expect(countRows(harness.client, "idempotency_keys")).toBe(0);
  });
});

describe("POST /api/v1/listings/:id/buy-now cancels pending offers and counters", () => {
  it("cancels every other pending buyer offer and seller counter with exact releases and credits", async () => {
    const otherBuyerA = createKycUser(harness.client, {
      email: "buy-now-other-buyer-a@example.com",
    });
    const otherBuyerASession = createAuthSession(harness, otherBuyerA);
    const otherBuyerB = createKycUser(harness.client, {
      email: "buy-now-other-buyer-b@example.com",
    });
    const otherBuyerBSession = createAuthSession(harness, otherBuyerB);
    const otherBuyerD = createKycUser(harness.client, {
      email: "buy-now-other-buyer-d@example.com",
    });
    const otherBuyerDSession = createAuthSession(harness, otherBuyerD);
    fundAm(buyer, 60_000);
    fundAm(otherBuyerA, 60_000);
    fundAm(otherBuyerB, 60_000);
    fundAm(otherBuyerD, 60_000);

    const listing = addListing();
    const otherOfferA = await createOfferThroughApi(listing.id, 41_000, otherBuyerASession);
    const counterA = await createCounterThroughApi(otherOfferA.id, 46_000);
    const otherOfferB = await createOfferThroughApi(listing.id, 42_000, otherBuyerBSession);
    const counterB = await createCounterThroughApi(otherOfferB.id, 47_000);
    const otherOfferD = await createOfferThroughApi(listing.id, 43_000, otherBuyerDSession);

    const parentABefore = readOffer(otherOfferA.id);
    const parentBBefore = readOffer(otherOfferB.id);
    expect(parentABefore.status).toBe("COUNTERED");
    expect(parentBBefore.status).toBe("COUNTERED");

    const buyerBefore = balances(buyer.id);
    const otherABefore = balances(otherBuyerA.id);
    const otherBBefore = balances(otherBuyerB.id);
    const otherDBefore = balances(otherBuyerD.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postBuyNow(listing.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order.offer_id).toBeNull();

    expect(readOffer(counterA.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(counterB.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(otherOfferD.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(otherOfferA.id)).toEqual(parentABefore);
    expect(readOffer(otherOfferB.id)).toEqual(parentBBefore);
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expect(countRows(harness.client, "orders")).toBe(1);

    const holdA = parentABefore.amountAm + parentABefore.shippingAm;
    const holdB = parentBBefore.amountAm + parentBBefore.shippingAm;
    const holdD = otherOfferD.amountAm + otherOfferD.shippingAm;

    expectSettlementTypes(counterA.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(counterA.id, otherBuyerA.id, holdA);
    expectFeeCredit(counterA.id, otherBuyerA.id, CANCELLED_CREDIT);
    expectSettlementTypes(counterB.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(counterB.id, otherBuyerB.id, holdB);
    expectFeeCredit(counterB.id, otherBuyerB.id, CANCELLED_CREDIT);
    expectSettlementTypes(otherOfferD.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(otherOfferD.id, otherBuyerD.id, holdD);
    expectFeeCredit(otherOfferD.id, otherBuyerD.id, CANCELLED_CREDIT);
    // Terminal parent rows receive no cancellation movement of their own.
    expectSettlementTypes(otherOfferA.id, []);
    expectSettlementTypes(otherOfferB.id, []);

    expect(balances(otherBuyerA.id)).toEqual({
      ...otherABefore,
      amAvailable: otherABefore.amAvailable + holdA + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(otherBuyerB.id)).toEqual({
      ...otherBBefore,
      amAvailable: otherBBefore.amAvailable + holdB + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(otherBuyerD.id)).toEqual({
      ...otherDBefore,
      amAvailable: otherDBefore.amAvailable + holdD + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable - TOTAL_COST,
    });
    expect(balances(seller.id)).toEqual(sellerBefore);

    expectBuyNowEscrow(listing.id, buyer.id);
    // Buy Now (1 + 3) and three cancellations (2 + 4 each).
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 7,
      entries: ledgerBefore.entries + 15,
    });
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expectEscrowMatchesOpenOrders();
    expectAllTransactionsBalanced();
  });

  it("cancels the Buy Now buyer's own pending offer with a full release and 1 AM credit", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const ownOffer = await createOfferThroughApi(listing.id, OFFER_AMOUNT);
    const ownOfferBefore = readOffer(ownOffer.id);
    expect(ownOfferBefore.status).toBe("PENDING");

    const buyerBefore = balances(buyer.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();
    const ownHold = ownOfferBefore.amountAm + ownOfferBefore.shippingAm;
    expect(buyerBefore.amHeld).toBe(ownHold);

    const response = await postBuyNow(listing.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order.offer_id).toBeNull();

    expect(readOffer(ownOffer.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expectSettlementTypes(ownOffer.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(ownOffer.id, buyer.id, ownHold);
    expectFeeCredit(ownOffer.id, buyer.id, CANCELLED_CREDIT);
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable + ownHold + CANCELLED_CREDIT - TOTAL_COST,
      amHeld: 0,
    });
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expect(countRows(harness.client, "orders")).toBe(1);
    expectBuyNowEscrow(listing.id, buyer.id);
    // Buy Now (1 + 3) and one cancellation (2 + 4).
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 3,
      entries: ledgerBefore.entries + 7,
    });
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expectEscrowMatchesOpenOrders();
    expectAllTransactionsBalanced();
  });
});

describe("POST /api/v1/listings/:id/buy-now idempotency", () => {
  it("replays the stored 201 for the same key without a second order or movement", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const key = harness.crypto.randomUuid();

    const first = await postBuyNow(listing.id, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as BuyNowBody;
    const order = readOrder(firstBody.data.order.id);
    const afterFirst = {
      order,
      listing: readListing(listing.id),
      balances: balances(buyer.id),
      ledger: ledgerSnapshot(),
      orders: countRows(harness.client, "orders"),
      idempotency: countRows(harness.client, "idempotency_keys"),
    };
    expect(afterFirst.idempotency).toBe(1);

    const replay = await postBuyNow(listing.id, key);
    expect(replay.status).toBe(201);
    expect((await replay.json()) as BuyNowBody).toEqual(firstBody);
    expect({
      order: readOrder(firstBody.data.order.id),
      listing: readListing(listing.id),
      balances: balances(buyer.id),
      ledger: ledgerSnapshot(),
      orders: countRows(harness.client, "orders"),
      idempotency: countRows(harness.client, "idempotency_keys"),
    }).toEqual(afterFirst);
    expect(transactionsFor(listing.id)).toHaveLength(1);
  });

  it("refuses a second Buy Now with a new key as 409 CONFLICT without a second order", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();

    const first = await postBuyNow(listing.id);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as BuyNowBody;
    const before = {
      order: readOrder(firstBody.data.order.id),
      listing: readListing(listing.id),
      balances: balances(buyer.id),
      ledger: ledgerSnapshot(),
      orders: countRows(harness.client, "orders"),
      idempotency: countRows(harness.client, "idempotency_keys"),
    };

    await expectError(await postBuyNow(listing.id), 409, "CONFLICT");

    expect({
      order: readOrder(firstBody.data.order.id),
      listing: readListing(listing.id),
      balances: balances(buyer.id),
      ledger: ledgerSnapshot(),
      orders: countRows(harness.client, "orders"),
      idempotency: countRows(harness.client, "idempotency_keys"),
    }).toEqual(before);
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(transactionsFor(listing.id)).toHaveLength(1);
  });
});

describe("POST /api/v1/listings/:id/buy-now rate limit", () => {
  it("limits the sixth Buy Now per user per minute with Retry-After and leaves another buyer unlimited", async () => {
    const otherBuyer = createKycUser(harness.client, {
      email: "buy-now-rate-limit-other@example.com",
    });
    const otherBuyerSession = createAuthSession(harness, otherBuyer);
    fundAm(buyer, 10_000);
    fundAm(otherBuyer, 2_000);

    const cheapListing = () =>
      addListing({
        askAm: 1_000,
        minOfferAm: 1_000,
        shippingAm: 0,
        initialAskAm: 1_000,
      });
    const listingsForRateLimit = Array.from({ length: 7 }, cheapListing);

    for (const [index, listing] of listingsForRateLimit.slice(0, 5).entries()) {
      const response = await postBuyNow(listing.id);
      expect(response.status, `buy now ${index + 1}`).toBe(201);
    }
    expect(countRows(harness.client, "orders")).toBe(5);
    expect(countRows(harness.client, "idempotency_keys")).toBe(5);

    const denied = await postBuyNow(listingsForRateLimit[5]?.id ?? "");
    await expectError(denied, 429, "RATE_LIMITED");
    const retryAfter = denied.headers.get("retry-after");
    if (retryAfter === null) {
      throw new Error("expected a Retry-After header on the rate-limited response");
    }
    expect(retryAfter).toMatch(/^\d+$/);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
    expect(readListing(listingsForRateLimit[5]?.id ?? "").status).toBe("ACTIVE");
    expect(countRows(harness.client, "orders")).toBe(5);
    expect(countRows(harness.client, "idempotency_keys")).toBe(5);

    const otherBuyerResponse = await postBuyNow(
      listingsForRateLimit[5]?.id ?? "",
      harness.crypto.randomUuid(),
      otherBuyerSession,
    );
    expect(otherBuyerResponse.status).toBe(201);
    expect(countRows(harness.client, "orders")).toBe(6);
    expect(readListing(listingsForRateLimit[5]?.id ?? "").status).toBe("SOLD");

    const stillDenied = await postBuyNow(listingsForRateLimit[6]?.id ?? "");
    await expectError(stillDenied, 429, "RATE_LIMITED");
    expect(readListing(listingsForRateLimit[6]?.id ?? "").status).toBe("ACTIVE");
    expect(countRows(harness.client, "orders")).toBe(6);
    expectAllTransactionsBalanced();
  });
});
