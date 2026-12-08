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
  createOffer as createOfferRow,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  type OfferStatus,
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
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-05 accept-offer contract (manager-defined, PLAN.md §3 D-10–D-12, D-26;
// §4.3–§4.4, §5.2–§5.5, §5.7, §6.3, §8.1, §8.3; docs/API.md §1.4–§1.6, §7, §8):
// - POST /api/v1/offers/:id/accept is the listing seller's PENDING original buyer
//   offer only. The listing may be ACTIVE, PAUSED, or EXPIRED while now <= expiry + 24h.
//   SOLD, REMOVED, and EXPIRED past the grace are CONFLICT.
// - Contract price is min(offer amount, current ask). When the ask dropped below the
//   offer, one OFFER_HOLD_DIFFERENCE moves the excess from held back to available; when
//   the contract equals the offer there is no difference transaction.
// - One OFFER_HOLD_TO_ESCROW then moves contract + shipping to platform escrow, one
//   FUNDED order is inserted with the original offer fee and ship-by = now + 3 business
//   days, the offer becomes ACCEPTED, and the listing becomes SOLD.
// - Every other PENDING buyer offer and PENDING seller counter on the listing becomes
//   CANCELLED with responded_at = now, one full hold release, and one exact 1 AM credit
//   each, referenced by that row's id. Original COUNTERED rows stay terminal.
// - The response is 201 { data: { order } } with exactly the documented order keys and
//   no address field. The accepted order receives no fee credit.
// - Accept is CSRF-protected and requires a UUID Idempotency-Key. Same key + same
//   request replays the stored 201 without a second order or movement; a new key on the
//   accepted offer is 409 CONFLICT; the same key with a different body is
//   IDEMPOTENCY_CONFLICT.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Offers and counters are created through the real
// M5-01/M5-04 routes for the acceptance paths; factory rows with real ledger holds are
// preconditions only for forbidden transitions and the no-rate-limit loop. No domain,
// service, or database mock. Notifications are M7-01 and are not asserted.

const AM = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const OFFER_HOLD = OFFER_AMOUNT + SHIPPING;
const OFFER_FEE = 200;
const COUNTER_AMOUNT = 46_000;
const CANCELLED_CREDIT = 1 * AM;
const EXPIRY_CREDIT = 2 * AM;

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

const NON_PENDING_STATUSES: readonly OfferStatus[] = [
  "WITHDRAWN",
  "REJECTED",
  "EXPIRED",
  "ACCEPTED",
  "COUNTERED",
  "CANCELLED",
];

type OrderDto = {
  id: string;
  listing_id: string;
  offer_id: string;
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

type AcceptBody = {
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

type RowsSnapshot = {
  offers: OfferRow[];
  listing: ListingRow;
  offersCount: number;
  ordersCount: number;
  ledger: LedgerSnapshot;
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
  seller = createKycUser(harness.client, { email: "offer-accept-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-accept-buyer@example.com" });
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

function readOrderByOfferId(offerId: string): OrderRow | undefined {
  return harness.client.db.select().from(orders).where(eq(orders.offerId, offerId)).get();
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

function rowsSnapshot(offerIds: readonly string[], listingId: string): RowsSnapshot {
  return {
    offers: offerIds.map(readOffer),
    listing: readListing(listingId),
    offersCount: countRows(harness.client, "offers"),
    ordersCount: countRows(harness.client, "orders"),
    ledger: ledgerSnapshot(),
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

const SETTLEMENT_TYPES = new Set([
  "FEE_CREDIT",
  "OFFER_HOLD_DIFFERENCE",
  "OFFER_HOLD_RELEASE",
  "OFFER_HOLD_TO_ESCROW",
]);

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

/** signedDelta > 0 adds to the hold; signedDelta < 0 releases from the hold. */
function expectHoldDifference(referenceId: string, buyerId: string, signedDelta: number): void {
  expect(signedDelta).not.toBe(0);
  const transactions = settlementTransactions(referenceId).filter(
    (transaction) => transaction.type === "OFFER_HOLD_DIFFERENCE",
  );
  expect(transactions).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error("expected an OFFER_HOLD_DIFFERENCE transaction");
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
    amount: -signedDelta,
  });
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_HELD",
    currency: "AM",
    amount: signedDelta,
  });
  expectBalanced(lines);
}

function expectHoldToEscrow(referenceId: string, buyerId: string, amount: number): void {
  const transactions = settlementTransactions(referenceId).filter(
    (transaction) => transaction.type === "OFFER_HOLD_TO_ESCROW",
  );
  expect(transactions).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error("expected an OFFER_HOLD_TO_ESCROW transaction");
  }
  expect(transaction.referenceType).toBe("OFFER");
  expect(transaction.referenceId).toBe(referenceId);

  const lines = ledgerLinesForTransaction(harness.client, transaction.id);
  expect(lines).toHaveLength(2);
  expectLine(lines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_HELD",
    currency: "AM",
    amount: -amount,
  });
  expectLine(lines, {
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_ESCROW",
    currency: "AM",
    amount,
  });
  expectBalanced(lines);
}

function expectedOrder(row: OrderRow): OrderDto {
  if (row.offerId === null) {
    throw new Error("expected an order created from an offer");
  }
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

async function postAccept(
  offerId: string,
  key: string | null = harness.crypto.randomUuid(),
  json?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/offers/${offerId}/accept`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers,
    ...(json === undefined ? {} : { json }),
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

async function editAsk(listingId: string, askAm: number): Promise<ListingRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}`, {
    method: "PATCH",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { ask_am: askAm },
  });
  expect(response.status).toBe(200);
  return readListing(listingId);
}

async function pauseListing(listingId: string): Promise<void> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/pause`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(response.status).toBe(200);
}

describe("POST /api/v1/offers/:id/accept without a price match", () => {
  it("escrows the full hold, creates one funded order, and sells the listing", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const offerBefore = readOffer(offer.id);
    const listingBefore = readListing(listing.id);
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();
    expect(buyerBefore).toMatchObject({ amHeld: OFFER_HOLD });

    const response = await postAccept(offer.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as AcceptBody;
    expect(Object.keys(body.data).sort()).toEqual(["order"]);
    expect(Object.keys(body.data.order).sort()).toEqual(ORDER_KEYS);

    const order = readOrderByOfferId(offer.id);
    if (order === undefined) {
      throw new Error("expected a funded order for the accepted offer");
    }
    expect(body.data.order).toEqual(expectedOrder(order));
    expect(body.data.order.id).toMatch(UUID_RE);
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: offer.id,
      buyer_id: buyer.id,
      seller_id: seller.id,
      item_price_am: OFFER_AMOUNT,
      shipping_am: SHIPPING,
      total_am: OFFER_HOLD,
      fee_am: OFFER_FEE,
      status: "funded",
      ship_by_at: addBusinessDays(now, 3),
      created_at: now,
    });
    expect(order).toMatchObject({
      status: "FUNDED",
      itemPriceAm: OFFER_AMOUNT,
      shippingAm: SHIPPING,
      totalAm: OFFER_HOLD,
      feeAm: OFFER_FEE,
      shipByAt: addBusinessDays(now, 3),
      createdAt: now,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("default_address");
    expect(countRows(harness.client, "orders")).toBe(1);

    const offerAfter = readOffer(offer.id);
    expect(offerAfter).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    expect({
      ...offerAfter,
      status: offerBefore.status,
      respondedAt: offerBefore.respondedAt,
      updatedAt: offerBefore.updatedAt,
    }).toEqual(offerBefore);

    const listingAfter = readListing(listing.id);
    expect(listingAfter).toMatchObject({ status: "SOLD", soldAt: now });
    expect({
      ...listingAfter,
      status: listingBefore.status,
      soldAt: listingBefore.soldAt,
      updatedAt: listingBefore.updatedAt,
    }).toEqual(listingBefore);

    expectSettlementTypes(offer.id, ["OFFER_HOLD_TO_ESCROW"]);
    expectHoldToEscrow(offer.id, buyer.id, OFFER_HOLD);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 1,
      entries: ledgerBefore.entries + 2,
    });

    expect(balances(buyer.id)).toEqual({ ...buyerBefore, amHeld: 0 });
    expect(balances(buyer.id).amAvailable).toBe(60_000 - OFFER_HOLD - OFFER_FEE);
    expect(balances(buyer.id).amAvailable).toBe(buyerBefore.amAvailable);
    expect(balances(seller.id)).toEqual(sellerBefore);
    expect(platformEscrowBalance()).toBe(order.totalAm);
    expect(platformEscrowBalance()).toBe(OFFER_HOLD);
    expectAllTransactionsBalanced();
  });

  it("releases the price-match difference and escrows min(offer, current ask)", async () => {
    fundAm(buyer, 60_000);
    fundAm(seller, 1_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const contractAm = OFFER_AMOUNT - AM;
    await editAsk(listing.id, contractAm);
    const releasedAm = OFFER_AMOUNT - contractAm;
    const targetHoldAm = contractAm + SHIPPING;
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();
    expect(readListing(listing.id).askAm).toBe(contractAm);

    const response = await postAccept(offer.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as AcceptBody;
    expect(Object.keys(body.data.order).sort()).toEqual(ORDER_KEYS);

    const order = readOrderByOfferId(offer.id);
    if (order === undefined) {
      throw new Error("expected a funded order for the accepted offer");
    }
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: offer.id,
      item_price_am: contractAm,
      shipping_am: SHIPPING,
      total_am: targetHoldAm,
      fee_am: OFFER_FEE,
      status: "funded",
      ship_by_at: addBusinessDays(now, 3),
      created_at: now,
    });
    expect(order.itemPriceAm).toBe(contractAm);
    expect(order.totalAm).toBe(targetHoldAm);

    expectSettlementTypes(offer.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);
    expectHoldDifference(offer.id, buyer.id, -releasedAm);
    expectHoldToEscrow(offer.id, buyer.id, targetHoldAm);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 2,
      entries: ledgerBefore.entries + 4,
    });

    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable + releasedAm,
      amHeld: 0,
    });
    expect(balances(seller.id)).toEqual(sellerBefore);
    expect(platformEscrowBalance()).toBe(order.totalAm);
    expect(platformEscrowBalance()).toBe(targetHoldAm);
    expect(readOffer(offer.id)).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expectAllTransactionsBalanced();
  });

  it("accepts a pending offer while the listing is PAUSED", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    await pauseListing(listing.id);
    const listingBefore = readListing(listing.id);
    expect(listingBefore.status).toBe("PAUSED");
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postAccept(offer.id);
    expect(response.status).toBe(201);

    expect(readOffer(offer.id)).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    const listingAfter = readListing(listing.id);
    expect(listingAfter).toMatchObject({ status: "SOLD", soldAt: now });
    expect({
      ...listingAfter,
      status: listingBefore.status,
      soldAt: listingBefore.soldAt,
      updatedAt: listingBefore.updatedAt,
    }).toEqual(listingBefore);
    expectSettlementTypes(offer.id, ["OFFER_HOLD_TO_ESCROW"]);
    expectHoldToEscrow(offer.id, buyer.id, OFFER_HOLD);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 1,
      entries: ledgerBefore.entries + 2,
    });
    expect(balances(buyer.id).amHeld).toBe(0);
    expect(platformEscrowBalance()).toBe(OFFER_HOLD);
    expect(countRows(harness.client, "orders")).toBe(1);
    expectAllTransactionsBalanced();
  });

  it("accepts an offer during the 24h listing-expiry grace and moves the listing to SOLD", async () => {
    fundAm(buyer, 60_000);
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offer = await createOfferThroughApi(listing.id);

    harness.setRealNow(listingExpiry + HOUR_MS);
    const now = harness.clock.now();

    // The read request runs the lazy sweep: the listing is already EXPIRED and the
    // offer expiry is clamped to the grace deadline, but the offer stays PENDING.
    const detail = await request(harness.app, `/api/v1/offers/${offer.id}`, {
      cookies: buyerSession.cookies,
    });
    expect(detail.status).toBe(200);
    expect(readListing(listing.id).status).toBe("EXPIRED");
    expect(readOffer(offer.id).expiresAt).toBe(listingExpiry + DAY_MS);
    const ledgerBefore = ledgerSnapshot();

    const response = await postAccept(offer.id);
    expect(response.status).toBe(201);

    expect(readOffer(offer.id)).toMatchObject({
      status: "ACCEPTED",
      respondedAt: now,
      expiresAt: listingExpiry + DAY_MS,
    });
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expectSettlementTypes(offer.id, ["OFFER_HOLD_TO_ESCROW"]);
    expectHoldToEscrow(offer.id, buyer.id, OFFER_HOLD);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 1,
      entries: ledgerBefore.entries + 2,
    });
    expect(balances(buyer.id).amHeld).toBe(0);
    expect(platformEscrowBalance()).toBe(OFFER_HOLD);
    expect(countRows(harness.client, "orders")).toBe(1);
    expectAllTransactionsBalanced();
  });
});

describe("POST /api/v1/offers/:id/accept forbidden states", () => {
  it("refuses a pending offer on a listing already EXPIRED past the grace with no movement", async () => {
    fundAm(buyer, 60_000);
    const now = harness.clock.now();
    const listing = addListing({
      status: "EXPIRED",
      expiresAt: now - DAY_MS - HOUR_MS,
    });
    const offer = createOfferRow(harness.client, {
      listing,
      buyer,
      now,
    });
    postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
    const before = rowsSnapshot([offer.id], listing.id);

    await expectError(await postAccept(offer.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
    expect(countRows(harness.client, "orders")).toBe(0);
  });

  it("refuses an EXPIRED listing past the grace, leaves the expiry sweep movement only, and creates no order", async () => {
    fundAm(buyer, 60_000);
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offer = await createOfferThroughApi(listing.id);
    const buyerBefore = balances(buyer.id);
    const ledgerBefore = ledgerSnapshot();

    harness.setRealNow(listingExpiry + DAY_MS + HOUR_MS);
    const now = harness.clock.now();

    await expectError(await postAccept(offer.id), 409, "CONFLICT");

    expect(countRows(harness.client, "orders")).toBe(0);
    expect(platformEscrowBalance()).toBe(0);
    const stored = readOffer(offer.id);
    expect(stored).toMatchObject({ status: "EXPIRED", respondedAt: now });
    expect(readListing(listing.id)).toMatchObject({ status: "EXPIRED", soldAt: null });
    // The only movement is the lazy sweep's 100% expiry settlement: full release + 2 AM.
    expectSettlementTypes(offer.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(offer.id, buyer.id, OFFER_HOLD);
    expectFeeCredit(offer.id, buyer.id, EXPIRY_CREDIT);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 2,
      entries: ledgerBefore.entries + 4,
    });
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable + OFFER_HOLD + EXPIRY_CREDIT,
      amHeld: 0,
    });

    const afterSweep = rowsSnapshot([offer.id], listing.id);
    await expectError(await postAccept(offer.id), 409, "CONFLICT");
    expect(rowsSnapshot([offer.id], listing.id)).toEqual(afterSweep);
    expectAllTransactionsBalanced();
  });

  it.each(["SOLD", "REMOVED"] as const)(
    "refuses an offer on a %s listing with 409 and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      harness.client.db.update(listings).set({ status }).where(eq(listings.id, listing.id)).run();
      const before = rowsSnapshot([offer.id], listing.id);

      await expectError(await postAccept(offer.id), 409, "CONFLICT");

      expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
      expect(countRows(harness.client, "orders")).toBe(0);
    },
  );

  it.each(NON_PENDING_STATUSES)(
    "refuses a %s buyer offer with 409 CONFLICT and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = createOfferRow(harness.client, {
        listing,
        buyer,
        status,
        now: harness.clock.now(),
      });
      postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
      const before = rowsSnapshot([offer.id], listing.id);

      await expectError(await postAccept(offer.id), 409, "CONFLICT");

      expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
      expect(countRows(harness.client, "orders")).toBe(0);
    },
  );

  it("refuses a seller counter with 409 CONFLICT and no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const parent = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(parent.id);
    const before = rowsSnapshot([parent.id, counter.id], listing.id);

    await expectError(await postAccept(counter.id), 409, "CONFLICT");

    expect(rowsSnapshot([parent.id, counter.id], listing.id)).toEqual(before);
    expect(countRows(harness.client, "orders")).toBe(0);
  });
});

describe("POST /api/v1/offers/:id/accept auto-cancels other pending rows", () => {
  it("cancels every other pending buyer offer and seller counter with one release and one 1 AM credit each", async () => {
    const otherBuyerA = createKycUser(harness.client, {
      email: "offer-accept-other-buyer-a@example.com",
    });
    const otherBuyerASession = createAuthSession(harness, otherBuyerA);
    const otherBuyerB = createKycUser(harness.client, {
      email: "offer-accept-other-buyer-b@example.com",
    });
    const otherBuyerBSession = createAuthSession(harness, otherBuyerB);
    const otherBuyerC = createKycUser(harness.client, {
      email: "offer-accept-other-buyer-c@example.com",
    });
    const otherBuyerCSession = createAuthSession(harness, otherBuyerC);
    fundAm(buyer, 60_000);
    fundAm(otherBuyerA, 60_000);
    fundAm(otherBuyerB, 60_000);
    fundAm(otherBuyerC, 60_000);

    const listing = addListing();
    const acceptedOffer = await createOfferThroughApi(listing.id, OFFER_AMOUNT);
    const otherOfferA = await createOfferThroughApi(listing.id, 41_000, otherBuyerASession);
    const otherOfferB = await createOfferThroughApi(listing.id, 42_000, otherBuyerBSession);
    const otherParentC = await createOfferThroughApi(listing.id, 43_000, otherBuyerCSession);
    const otherCounterC = await createCounterThroughApi(otherParentC.id, COUNTER_AMOUNT);
    const otherParentCBefore = readOffer(otherParentC.id);
    expect(otherParentCBefore.status).toBe("COUNTERED");

    const acceptedBuyerBefore = balances(buyer.id);
    const otherABefore = balances(otherBuyerA.id);
    const otherBBefore = balances(otherBuyerB.id);
    const otherCBefore = balances(otherBuyerC.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postAccept(acceptedOffer.id);
    expect(response.status).toBe(201);

    expect(readOffer(acceptedOffer.id)).toMatchObject({
      status: "ACCEPTED",
      respondedAt: now,
    });
    expect(readOffer(otherOfferA.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(otherOfferB.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(otherCounterC.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(otherParentC.id)).toEqual(otherParentCBefore);
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });

    // The accepted offer only moves its hold to escrow; it receives no fee credit.
    expectSettlementTypes(acceptedOffer.id, ["OFFER_HOLD_TO_ESCROW"]);
    expectHoldToEscrow(acceptedOffer.id, buyer.id, OFFER_HOLD);

    const otherAHold = otherOfferA.amountAm + otherOfferA.shippingAm;
    const otherBHold = otherOfferB.amountAm + otherOfferB.shippingAm;
    const otherCHold = otherParentC.amountAm + otherParentC.shippingAm;
    expectSettlementTypes(otherOfferA.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(otherOfferA.id, otherBuyerA.id, otherAHold);
    expectFeeCredit(otherOfferA.id, otherBuyerA.id, CANCELLED_CREDIT);
    expectSettlementTypes(otherOfferB.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(otherOfferB.id, otherBuyerB.id, otherBHold);
    expectFeeCredit(otherOfferB.id, otherBuyerB.id, CANCELLED_CREDIT);
    expectSettlementTypes(otherCounterC.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(otherCounterC.id, otherBuyerC.id, otherCHold);
    expectFeeCredit(otherCounterC.id, otherBuyerC.id, CANCELLED_CREDIT);
    expectSettlementTypes(otherParentC.id, []);

    // Each cancelled buyer paid the 2 AM fee and got exactly the 1 AM 50% credit back.
    expect(balances(otherBuyerA.id)).toEqual({
      ...otherABefore,
      amAvailable: otherABefore.amAvailable + otherAHold + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(otherBuyerB.id)).toEqual({
      ...otherBBefore,
      amAvailable: otherBBefore.amAvailable + otherBHold + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(otherBuyerC.id)).toEqual({
      ...otherCBefore,
      amAvailable: otherCBefore.amAvailable + otherCHold + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(buyer.id)).toEqual({ ...acceptedBuyerBefore, amHeld: 0 });
    expect(balances(seller.id)).toEqual(sellerBefore);

    expect(countRows(harness.client, "orders")).toBe(1);
    expect(platformEscrowBalance()).toBe(OFFER_HOLD);
    // Escrow + three cancellations x (release + credit).
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 7,
      entries: ledgerBefore.entries + 14,
    });
    expectAllTransactionsBalanced();
  });
});

describe("POST /api/v1/offers/:id/accept idempotency", () => {
  it("replays the stored 201 for the same key without a second order, cancellation, or movement", async () => {
    const otherBuyer = createKycUser(harness.client, {
      email: "offer-accept-idempotent-other@example.com",
    });
    const otherBuyerSession = createAuthSession(harness, otherBuyer);
    fundAm(buyer, 60_000);
    fundAm(otherBuyer, 60_000);

    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const otherOffer = await createOfferThroughApi(listing.id, 41_000, otherBuyerSession);
    const key = harness.crypto.randomUuid();

    const first = await postAccept(offer.id, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as AcceptBody;
    const afterFirst = rowsSnapshot([offer.id, otherOffer.id], listing.id);
    const otherBuyerAfterFirst = balances(otherBuyer.id);

    const replay = await postAccept(offer.id, key);
    expect(replay.status).toBe(201);
    expect((await replay.json()) as AcceptBody).toEqual(firstBody);
    expect(rowsSnapshot([offer.id, otherOffer.id], listing.id)).toEqual(afterFirst);
    expect(balances(otherBuyer.id)).toEqual(otherBuyerAfterFirst);
    expect(countRows(harness.client, "orders")).toBe(1);
    expectSettlementTypes(otherOffer.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
  });

  it("refuses a second accept with a new key as 409 CONFLICT without a second order", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);

    const first = await postAccept(offer.id);
    expect(first.status).toBe(201);
    const afterFirst = rowsSnapshot([offer.id], listing.id);

    await expectError(await postAccept(offer.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id], listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "orders")).toBe(1);
  });

  it("rejects the same key with a different request hash as 409 IDEMPOTENCY_CONFLICT", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postAccept(offer.id, key);
    expect(first.status).toBe(201);
    const afterFirst = rowsSnapshot([offer.id], listing.id);

    await expectError(
      await postAccept(offer.id, key, { retry: true }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    expect(rowsSnapshot([offer.id], listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "orders")).toBe(1);
  });
});

describe("POST /api/v1/offers/:id/accept rate limit", () => {
  it("does not rate-limit repeated accepts", async () => {
    fundAm(buyer, 60_000);
    const targets = Array.from({ length: 11 }, () => {
      const listing = addListing({
        askAm: 10_000,
        minOfferAm: 5_000,
        shippingAm: 0,
        initialAskAm: 10_000,
      });
      const offer = createOfferRow(harness.client, {
        listing,
        buyer,
        amount: 5_000,
        now: harness.clock.now(),
      });
      postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
      return { listing, offer };
    });

    for (const [index, target] of targets.entries()) {
      const response = await postAccept(target.offer.id);
      expect(response.status, `accept ${index + 1}`).toBe(201);
    }

    expect(countRows(harness.client, "orders")).toBe(11);
    for (const target of targets) {
      expect(readOffer(target.offer.id).status).toBe("ACCEPTED");
      expect(readListing(target.listing.id).status).toBe("SOLD");
    }
    expect(platformEscrowBalance()).toBe(11 * 5_000);
    expectAllTransactionsBalanced();
  });
});
