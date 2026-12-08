import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerTransactions, listings, offers, orders } from "../../src/db/schema.js";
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
  PLATFORM_AM_REVENUE,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-08 cross-cutting flow contract (PLAN.md §4.3–§4.4, §5.2–§5.5, §6.3,
// §8.3; docs/API.md §7; docs/TESTING.md §2.5, §6.10):
// - A price drop between several paid offers must not break the contract price:
//   accepting one offer escrows min(offer, current ask) plus shipping, releases
//   the price-match difference, and cancels every other pending buyer offer and
//   pending seller counter with the full hold release and an exact 1 AM credit.
//   Original COUNTERED rows stay terminal and receive no cancellation movement.
// - The whole M5 action mix (withdraw, reject, counter-reject, counter-accept,
//   accept, Buy Now) keeps every ledger transaction sum-zero, every fee credit
//   sourced from platform revenue, escrow equal to the open order totals, and
//   every user balance non-negative with no stranded hold.
// - Two concurrent Buy Now requests on one listing create exactly one order; the
//   losing request is CONFLICT and moves no money.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger,
// real sessions, and the injected clock. Offers and counters are created through
// the real M5 routes; factories only build the listing and funded accounts.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_FEE = 200;
const BUY_NOW_FEE = 100;
const CANCELLED_CREDIT = 1 * AM;
const TOTAL_BUY_NOW_COST = ASK + SHIPPING + BUY_NOW_FEE;

const SETTLEMENT_TYPES = new Set([
  "FEE_CREDIT",
  "OFFER_HOLD_DIFFERENCE",
  "OFFER_HOLD_RELEASE",
  "OFFER_HOLD_TO_ESCROW",
]);

const OPEN_ORDER_STATUSES = new Set(["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"]);

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type OfferBody = {
  data: { offer: { id: string } };
};

type LedgerTransactionRow = typeof ledgerTransactions.$inferSelect;
type Balances = ReturnType<typeof getWalletBalances>;

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "m5-flow-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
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

function addBuyer(label: string): { buyer: UserRow; session: AuthSessionCookies } {
  const buyer = createKycUser(harness.client, { email: `m5-flow-${label}@example.com` });
  fundAm(buyer, 60_000);
  return { buyer, session: createAuthSession(harness, buyer) };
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

function readOrderByOfferId(offerId: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.offerId, offerId)).get();
  if (row === undefined) {
    throw new Error(`expected an order for offer ${offerId}`);
  }
  return row;
}

function readOrderByListingId(listingId: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.listingId, listingId)).get();
  if (row === undefined) {
    throw new Error(`expected an order for listing ${listingId}`);
  }
  return row;
}

function balances(userId: string): Balances {
  return getWalletBalances(harness.client, userId);
}

function ledgerBalance(account: typeof PLATFORM_AM_ESCROW | typeof PLATFORM_AM_REVENUE): number {
  return createLedgerService(harness.client).getBalance(account);
}

function transactionsFor(referenceId: string): LedgerTransactionRow[] {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, referenceId))
    .all();
}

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
    `settlement types for ${referenceId}`,
  ).toEqual([...types].sort());
}

function expectTransactionLines(
  referenceId: string,
  type: string,
  expected: ReadonlyArray<{
    ownerType: string;
    ownerId: string;
    accountKind: string;
    currency: string;
    amount: number;
  }>,
): void {
  const transactions = transactionsFor(referenceId).filter(
    (transaction) => transaction.type === type,
  );
  expect(transactions, `${type} for ${referenceId}`).toHaveLength(1);
  const transaction = transactions[0];
  if (transaction === undefined) {
    throw new Error(`expected a ${type} transaction for ${referenceId}`);
  }

  const lines = ledgerLinesForTransaction(harness.client, transaction.id);
  expect(lines).toHaveLength(expected.length);
  for (const line of expected) {
    expect(lines).toEqual(expect.arrayContaining([expect.objectContaining(line)]));
  }
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

function assertAllTransactionsZero(): void {
  const rows = harness.client.sqlite
    .prepare(
      `SELECT transaction_id, SUM(amount) AS total
       FROM ledger_entries
       GROUP BY transaction_id`,
    )
    .all() as Array<{ transaction_id: string; total: number }>;

  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.total, `ledger transaction ${row.transaction_id} must sum to zero`).toBe(0);
  }
  expect(rows.reduce((sum, row) => sum + row.total, 0)).toBe(0);
}

function assertNoNegativeUserBalances(userIds: readonly string[]): void {
  for (const userId of userIds) {
    const userBalances = balances(userId);
    expect(userBalances.mad, `MAD for ${userId}`).toBeGreaterThanOrEqual(0);
    expect(userBalances.amAvailable, `AM available for ${userId}`).toBeGreaterThanOrEqual(0);
    expect(userBalances.amHeld, `AM held for ${userId}`).toBeGreaterThanOrEqual(0);
  }
}

function assertFeeCreditsFromPlatformRevenue(): number {
  const credits = harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "FEE_CREDIT"))
    .all();

  for (const credit of credits) {
    const lines = ledgerLinesForTransaction(harness.client, credit.id);
    expect(lines).toHaveLength(2);

    const revenueLine = lines.find(
      (line) => line.ownerType === "PLATFORM" && line.accountKind === "PLATFORM_AM_REVENUE",
    );
    const userLine = lines.find(
      (line) => line.ownerType === "USER" && line.accountKind === "USER_AM_AVAILABLE",
    );
    if (revenueLine === undefined || userLine === undefined) {
      throw new Error(`fee credit ${credit.id} must post platform revenue and user available`);
    }
    expect(userLine.amount).toBeGreaterThan(0);
    expect(revenueLine.amount).toBe(-userLine.amount);
    expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
  }

  return credits.length;
}

function allOrders(): OrderRow[] {
  return harness.client.db.select().from(orders).all();
}

function assertEscrowMatchesOpenOrders(): number {
  const escrow = ledgerBalance(PLATFORM_AM_ESCROW);
  const openTotal = allOrders()
    .filter((order) => OPEN_ORDER_STATUSES.has(order.status))
    .reduce((sum, order) => sum + order.totalAm, 0);
  expect(escrow).toBe(openTotal);
  return escrow;
}

async function postOffer(
  listingId: string,
  amountAm: number,
  session: AuthSessionCookies,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as OfferBody;
  return readOffer(body.data.offer.id);
}

async function postCounter(offerId: string, amountAm: number): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as OfferBody;
  return readOffer(body.data.offer.id);
}

function postOfferAction(
  action: "withdraw" | "reject" | "accept" | "counter-accept" | "counter-reject",
  offerId: string,
  session: AuthSessionCookies,
): Promise<Response> {
  return request(harness.app, `/api/v1/offers/${offerId}/${action}`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
}

function postBuyNow(listingId: string, session: AuthSessionCookies): Promise<Response> {
  return request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);
  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
}

describe("M5 multi-offer price-match flow", () => {
  it("accepts one offer after a price drop, cancels every other pending row, and keeps the ledger exact", async () => {
    const a = addBuyer("price-match-a");
    const b = addBuyer("price-match-b");
    const c = addBuyer("price-match-c");
    const d = addBuyer("price-match-d");

    const listing = addListing({ priceDropEnabled: 1 });
    const offerA = await postOffer(listing.id, 49_900, a.session);
    expect(readListing(listing.id).askAm).toBe(49_900);
    const offerB = await postOffer(listing.id, 41_000, b.session);
    expect(readListing(listing.id).askAm).toBe(49_800);
    const offerC = await postOffer(listing.id, 42_000, c.session);
    expect(readListing(listing.id).askAm).toBe(49_700);
    const counterC = await postCounter(offerC.id, 46_000);
    expect(readOffer(offerC.id).status).toBe("COUNTERED");
    const offerD = await postOffer(listing.id, 43_000, d.session);
    expect(readListing(listing.id).askAm).toBe(49_600);

    const parentCBefore = readOffer(offerC.id);
    const aBefore = balances(a.buyer.id);
    const bBefore = balances(b.buyer.id);
    const cBefore = balances(c.buyer.id);
    const dBefore = balances(d.buyer.id);
    const sellerBefore = balances(seller.id);
    const revenueBefore = ledgerBalance(PLATFORM_AM_REVENUE);
    expect(ledgerBalance(PLATFORM_AM_ESCROW)).toBe(0);

    const now = harness.clock.now();
    const response = await postOfferAction("accept", offerA.id, sellerSession);
    expect(response.status).toBe(201);

    const order = readOrderByOfferId(offerA.id);
    expect(order).toMatchObject({
      listingId: listing.id,
      buyerId: a.buyer.id,
      sellerId: seller.id,
      itemPriceAm: 49_600,
      shippingAm: SHIPPING,
      totalAm: 49_600 + SHIPPING,
      feeAm: OFFER_FEE,
      status: "FUNDED",
    });

    expect(readOffer(offerA.id)).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    expect(readOffer(offerB.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(counterC.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(offerD.id)).toMatchObject({ status: "CANCELLED", respondedAt: now });
    expect(readOffer(offerC.id)).toEqual(parentCBefore);
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });

    // The accepted offer releases the 300 price-match difference and escrows the
    // contract price plus shipping.
    expectSettlementTypes(offerA.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);
    expectTransactionLines(offerA.id, "OFFER_HOLD_DIFFERENCE", [
      {
        ownerType: "USER",
        ownerId: a.buyer.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: 300,
      },
      {
        ownerType: "USER",
        ownerId: a.buyer.id,
        accountKind: "USER_AM_HELD",
        currency: "AM",
        amount: -300,
      },
    ]);
    expectTransactionLines(offerA.id, "OFFER_HOLD_TO_ESCROW", [
      {
        ownerType: "USER",
        ownerId: a.buyer.id,
        accountKind: "USER_AM_HELD",
        currency: "AM",
        amount: -(49_600 + SHIPPING),
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: 49_600 + SHIPPING,
      },
    ]);

    // Every other pending row gets one full release and one exact 1 AM credit.
    for (const [offer, buyer, hold] of [
      [offerB, b.buyer, 41_000 + SHIPPING],
      [counterC, c.buyer, 42_000 + SHIPPING],
      [offerD, d.buyer, 43_000 + SHIPPING],
    ] as const) {
      expectSettlementTypes(offer.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
      expectTransactionLines(offer.id, "OFFER_HOLD_RELEASE", [
        {
          ownerType: "USER",
          ownerId: buyer.id,
          accountKind: "USER_AM_AVAILABLE",
          currency: "AM",
          amount: hold,
        },
        {
          ownerType: "USER",
          ownerId: buyer.id,
          accountKind: "USER_AM_HELD",
          currency: "AM",
          amount: -hold,
        },
      ]);
      expectTransactionLines(offer.id, "FEE_CREDIT", [
        {
          ownerType: "PLATFORM",
          ownerId: "PLATFORM",
          accountKind: "PLATFORM_AM_REVENUE",
          currency: "AM",
          amount: -CANCELLED_CREDIT,
        },
        {
          ownerType: "USER",
          ownerId: buyer.id,
          accountKind: "USER_AM_AVAILABLE",
          currency: "AM",
          amount: CANCELLED_CREDIT,
        },
      ]);
    }
    expectSettlementTypes(offerC.id, []);

    expect(balances(a.buyer.id)).toEqual({
      ...aBefore,
      amAvailable: aBefore.amAvailable + 300,
      amHeld: 0,
    });
    expect(balances(b.buyer.id)).toEqual({
      ...bBefore,
      amAvailable: bBefore.amAvailable + 41_000 + SHIPPING + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(c.buyer.id)).toEqual({
      ...cBefore,
      amAvailable: cBefore.amAvailable + 42_000 + SHIPPING + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(d.buyer.id)).toEqual({
      ...dBefore,
      amAvailable: dBefore.amAvailable + 43_000 + SHIPPING + CANCELLED_CREDIT,
      amHeld: 0,
    });
    expect(balances(seller.id)).toEqual(sellerBefore);

    // The accepted buyer paid the contract plus shipping plus the 2 AM fee.
    expect(balances(a.buyer.id).amAvailable).toBe(60_000 - (49_600 + SHIPPING + OFFER_FEE));
    for (const buyer of [b.buyer, c.buyer, d.buyer]) {
      expect(balances(buyer.id).amAvailable).toBe(60_000 - CANCELLED_CREDIT);
    }

    expect(ledgerBalance(PLATFORM_AM_REVENUE)).toBe(revenueBefore - 3 * CANCELLED_CREDIT);
    expect(ledgerBalance(PLATFORM_AM_ESCROW)).toBe(order.totalAm);
    expect(assertEscrowMatchesOpenOrders()).toBe(order.totalAm);
    expect(assertFeeCreditsFromPlatformRevenue()).toBe(3);
    expect(countRows(harness.client, "orders")).toBe(1);

    assertAllTransactionsZero();
    assertNoNegativeUserBalances([a.buyer.id, b.buyer.id, c.buyer.id, d.buyer.id, seller.id]);
  });
});

describe("M5 ledger invariants across the whole offer action mix", () => {
  it("balances every action and sources every fee credit from platform revenue", async () => {
    const withdrawer = addBuyer("mix-withdraw");
    const rejected = addBuyer("mix-reject");
    const counterRejector = addBuyer("mix-counter-reject");
    const counterAcceptor = addBuyer("mix-counter-accept");
    const acceptor = addBuyer("mix-accept");
    const buyNow = addBuyer("mix-buy-now");

    const withdrawListing = addListing();
    const withdrawOffer = await postOffer(withdrawListing.id, 40_000, withdrawer.session);
    expect((await postOfferAction("withdraw", withdrawOffer.id, withdrawer.session)).status).toBe(
      200,
    );

    const rejectListing = addListing();
    const rejectedOffer = await postOffer(rejectListing.id, 41_000, rejected.session);
    expect((await postOfferAction("reject", rejectedOffer.id, sellerSession)).status).toBe(200);

    const counterRejectListing = addListing();
    const counterRejectOffer = await postOffer(
      counterRejectListing.id,
      42_000,
      counterRejector.session,
    );
    const rejectedCounter = await postCounter(counterRejectOffer.id, 45_000);
    expect(
      (await postOfferAction("counter-reject", rejectedCounter.id, counterRejector.session)).status,
    ).toBe(200);

    const counterAcceptListing = addListing();
    const counterAcceptOffer = await postOffer(
      counterAcceptListing.id,
      44_000,
      counterAcceptor.session,
    );
    const acceptedCounter = await postCounter(counterAcceptOffer.id, 47_000);
    expect(
      (await postOfferAction("counter-accept", acceptedCounter.id, counterAcceptor.session)).status,
    ).toBe(201);

    const acceptListing = addListing();
    const acceptedOffer = await postOffer(acceptListing.id, 40_000, acceptor.session);
    expect((await postOfferAction("accept", acceptedOffer.id, sellerSession)).status).toBe(201);

    const buyNowListing = addListing();
    expect((await postBuyNow(buyNowListing.id, buyNow.session)).status).toBe(201);

    expect(readOffer(withdrawOffer.id).status).toBe("WITHDRAWN");
    expect(readOffer(rejectedOffer.id).status).toBe("REJECTED");
    expect(readOffer(rejectedCounter.id).status).toBe("REJECTED");
    expect(readOffer(counterRejectOffer.id).status).toBe("COUNTERED");
    expect(readOffer(acceptedCounter.id).status).toBe("ACCEPTED");
    expect(readOffer(counterAcceptOffer.id).status).toBe("COUNTERED");
    expect(readOffer(acceptedOffer.id).status).toBe("ACCEPTED");
    expect(readListing(withdrawListing.id).status).toBe("ACTIVE");
    expect(readListing(rejectListing.id).status).toBe("ACTIVE");
    expect(readListing(counterRejectListing.id).status).toBe("ACTIVE");
    expect(readListing(counterAcceptListing.id).status).toBe("SOLD");
    expect(readListing(acceptListing.id).status).toBe("SOLD");
    expect(readListing(buyNowListing.id).status).toBe("SOLD");

    expect(
      harness.client.db
        .select()
        .from(offers)
        .all()
        .filter((offer) => offer.status === "PENDING"),
    ).toHaveLength(0);

    const orderFromCounter = readOrderByOfferId(acceptedCounter.id);
    const orderFromAccept = readOrderByOfferId(acceptedOffer.id);
    const orderFromBuyNow = readOrderByListingId(buyNowListing.id);
    expect(orderFromCounter).toMatchObject({
      itemPriceAm: 47_000,
      shippingAm: SHIPPING,
      totalAm: 47_000 + SHIPPING,
      feeAm: OFFER_FEE,
      status: "FUNDED",
    });
    expect(orderFromAccept).toMatchObject({
      itemPriceAm: 40_000,
      shippingAm: SHIPPING,
      totalAm: 40_000 + SHIPPING,
      feeAm: OFFER_FEE,
      status: "FUNDED",
    });
    expect(orderFromBuyNow).toMatchObject({
      offerId: null,
      itemPriceAm: ASK,
      shippingAm: SHIPPING,
      totalAm: ASK + SHIPPING,
      feeAm: BUY_NOW_FEE,
      status: "FUNDED",
    });
    expect(countRows(harness.client, "orders")).toBe(3);

    // Each funded order's escrow movement equals its own total.
    expectTransactionLines(acceptedCounter.id, "OFFER_HOLD_TO_ESCROW", [
      {
        ownerType: "USER",
        ownerId: counterAcceptor.buyer.id,
        accountKind: "USER_AM_HELD",
        currency: "AM",
        amount: -(47_000 + SHIPPING),
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: orderFromCounter.totalAm,
      },
    ]);
    expectTransactionLines(acceptedOffer.id, "OFFER_HOLD_TO_ESCROW", [
      {
        ownerType: "USER",
        ownerId: acceptor.buyer.id,
        accountKind: "USER_AM_HELD",
        currency: "AM",
        amount: -(40_000 + SHIPPING),
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: orderFromAccept.totalAm,
      },
    ]);
    expectTransactionLines(buyNowListing.id, "BUY_NOW_ESCROW", [
      {
        ownerType: "USER",
        ownerId: buyNow.buyer.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: -TOTAL_BUY_NOW_COST,
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: orderFromBuyNow.totalAm,
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_REVENUE",
        currency: "AM",
        amount: BUY_NOW_FEE,
      },
    ]);

    const all = allOrders();
    for (const order of all) {
      expect(order.totalAm).toBe(order.itemPriceAm + order.shippingAm);
    }
    const openTotal = all.reduce((sum, order) => sum + order.totalAm, 0);
    expect(openTotal).toBe(47_000 + SHIPPING + 40_000 + SHIPPING + ASK + SHIPPING);
    expect(ledgerBalance(PLATFORM_AM_ESCROW)).toBe(openTotal);

    const types = new Set(
      harness.client.db
        .select({ type: ledgerTransactions.type })
        .from(ledgerTransactions)
        .all()
        .map((row) => row.type),
    );
    for (const expected of [
      "OFFER_FEE",
      "OFFER_HOLD",
      "OFFER_HOLD_RELEASE",
      "OFFER_HOLD_DIFFERENCE",
      "OFFER_HOLD_TO_ESCROW",
      "BUY_NOW_ESCROW",
      "FEE_CREDIT",
    ]) {
      expect(types.has(expected), `missing ledger type ${expected}`).toBe(true);
    }

    // Three cancellations credit 1 AM each; no other M5 action pays a credit.
    expect(assertFeeCreditsFromPlatformRevenue()).toBe(3);

    assertAllTransactionsZero();
    assertNoNegativeUserBalances([
      withdrawer.buyer.id,
      rejected.buyer.id,
      counterRejector.buyer.id,
      counterAcceptor.buyer.id,
      acceptor.buyer.id,
      buyNow.buyer.id,
      seller.id,
    ]);
    for (const buyer of [
      withdrawer.buyer,
      rejected.buyer,
      counterRejector.buyer,
      counterAcceptor.buyer,
      acceptor.buyer,
      buyNow.buyer,
    ]) {
      expect(balances(buyer.id).amHeld, `stranded hold for ${buyer.id}`).toBe(0);
    }
    expect(assertEscrowMatchesOpenOrders()).toBe(openTotal);
  });
});

describe("M5 concurrent Buy Now", () => {
  it("serializes two buyers into exactly one order and moves no money for the loser", async () => {
    const first = addBuyer("concurrent-first");
    const second = addBuyer("concurrent-second");
    const listing = addListing();

    const responses = await Promise.all([
      postBuyNow(listing.id, first.session),
      postBuyNow(listing.id, second.session),
    ]);
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const rejectedResponse = responses.find((response) => response.status === 409);
    if (rejectedResponse === undefined) {
      throw new Error("expected one losing Buy Now response");
    }
    await expectError(rejectedResponse, 409, "CONFLICT");

    const listedOrders = allOrders();
    expect(listedOrders).toHaveLength(1);
    const order = listedOrders[0];
    if (order === undefined) {
      throw new Error("expected one funded order");
    }
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD" });
    expect(ledgerBalance(PLATFORM_AM_ESCROW)).toBe(order.totalAm);
    expect(assertEscrowMatchesOpenOrders()).toBe(order.totalAm);

    const winner = order.buyerId === first.buyer.id ? first : second;
    const loser = winner === first ? second : first;
    expect(balances(winner.buyer.id)).toEqual({
      mad: 39_900,
      amAvailable: 60_000 - TOTAL_BUY_NOW_COST,
      amHeld: 0,
    });
    expect(balances(loser.buyer.id)).toEqual({ mad: 39_900, amAvailable: 60_000, amHeld: 0 });
    expect(balances(seller.id)).toEqual({ mad: 0, amAvailable: 0, amHeld: 0 });

    expect(assertFeeCreditsFromPlatformRevenue()).toBe(0);
    assertAllTransactionsZero();
    assertNoNegativeUserBalances([first.buyer.id, second.buyer.id, seller.id]);
  });
});
