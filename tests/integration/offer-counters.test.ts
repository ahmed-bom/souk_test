import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerTransactions, listings, offers, orders } from "../../src/db/schema.js";
import { addBusinessDays } from "../../src/domain/business-days.js";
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
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  postBuyAmSetup,
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-04 counters contract (manager-defined, PLAN.md §3 D-10, D-11, D-12, D-26;
// §4.2-§4.4, §5.3, §5.5, §5.7, §6.3, §8.1, §8.3; docs/API.md §1.4-§1.6, §7, §8):
// - POST /api/v1/offers/:id/counter is the seller's PENDING buyer offer on an ACTIVE or
//   PAUSED listing. The amount is an integer strictly above the original offer and at
//   most the current ask. It creates a PENDING SELLER_COUNTER for 24h with the parent
//   buyer/seller, the original shipping, fee 0, and the parent snapshot. The original
//   becomes COUNTERED. No ledger, hold, fee, offer_count, or ask movement.
// - POST /api/v1/offers/:id/counter-accept is the buyer's PENDING seller counter. The
//   contract price is min(counter, current ask); the hold is adjusted by exactly the
//   difference (added, released, or untouched), then moved to escrow, one FUNDED order
//   is created with the original buyer-offer fee, and every other pending buyer offer
//   and pending seller counter on the listing is cancelled with a full hold release and
//   a 1 AM credit each.
// - POST /api/v1/offers/:id/counter-reject is the buyer's PENDING seller counter. The
//   parent hold is released, exactly 1 AM is credited, the counter becomes REJECTED, and
//   the parent stays COUNTERED.
// - Counters expire 24h after creation through the real lazy sweep: hold released,
//   exactly 1 AM credited, parent stays COUNTERED, and accept/reject afterwards is 409
//   with no double movement.
// - Both actions are CSRF-protected and require a UUID Idempotency-Key; replays do not
//   duplicate orders or movements. Counter creation has no rate limit.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Offers and counters are created through the real
// M5-01/M5-04 routes for the acceptance paths; factory rows with real ledger holds are
// preconditions only for forbidden transitions. No domain, service, or database mock.

const AM = 100;
const HOUR_MS = 3_600_000;
const COUNTER_TTL_MS = 24 * HOUR_MS;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const OFFER_HOLD = OFFER_AMOUNT + SHIPPING;
const COUNTER_AMOUNT = 45_000;
const OFFER_FEE = 200;
const REJECT_CREDIT = 1 * AM;
const CANCELLED_CREDIT = 1 * AM;

const DETAIL_KEYS = [
  "amount_am",
  "buyer_id",
  "counter_offer_id",
  "created_at",
  "expires_at",
  "fee_am",
  "hold_am",
  "id",
  "kind",
  "listing",
  "listing_id",
  "listing_title",
  "parent_offer_id",
  "responded_at",
  "seller_id",
  "shipping_am",
  "status",
].sort();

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

type OfferDetailDto = {
  id: string;
  listing_id: string;
  listing_title: string;
  kind: string;
  amount_am: number;
  shipping_am: number;
  fee_am: number;
  hold_am: number;
  status: string;
  expires_at: number;
  created_at: number;
  counter_offer_id: string | null;
  buyer_id: string;
  seller_id: string;
  parent_offer_id: string | null;
  responded_at: number | null;
  listing: Record<string, unknown>;
};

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

type CounterBody = {
  data: { offer: OfferDetailDto };
};

type CounterAcceptBody = {
  data: { order: OrderDto };
};

type CounterRejectBody = {
  data: {
    offer: OfferDetailDto;
    hold_released_am: number;
    credited_am: number;
  };
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type OrderRow = typeof orders.$inferSelect;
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
  seller = createKycUser(harness.client, { email: "offer-counters-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-counters-buyer@example.com" });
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

function expectedDetail(row: OfferRow, counterOfferId: string | null): OfferDetailDto {
  const snapshot = JSON.parse(row.listingSnapshotJson) as Record<string, unknown>;
  return {
    id: row.id,
    listing_id: row.listingId,
    listing_title: snapshot.title as string,
    kind: row.kind.toLowerCase(),
    amount_am: row.amountAm,
    shipping_am: row.shippingAm,
    fee_am: row.feeAm,
    hold_am: row.amountAm + row.shippingAm,
    status: row.status.toLowerCase(),
    expires_at: row.expiresAt,
    created_at: row.createdAt,
    counter_offer_id: counterOfferId,
    buyer_id: row.buyerId,
    seller_id: row.sellerId,
    parent_offer_id: row.parentOfferId,
    responded_at: row.respondedAt,
    listing: snapshot,
  };
}

function expectOfferDetail(
  detail: OfferDetailDto,
  stored: OfferRow,
  counterOfferId: string | null,
) {
  expect(Object.keys(detail).sort()).toEqual(DETAIL_KEYS);
  expect(detail).toEqual(expectedDetail(stored, counterOfferId));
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

async function postCounter(
  offerId: string,
  body: unknown,
  key: string | null = harness.crypto.randomUuid(),
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers,
    json: body,
  });
}

async function postCounterAccept(
  counterId: string,
  key: string | null = harness.crypto.randomUuid(),
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/offers/${counterId}/counter-accept`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers,
  });
}

async function postCounterReject(
  counterId: string,
  key: string | null = harness.crypto.randomUuid(),
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/offers/${counterId}/counter-reject`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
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
  key: string | null = harness.crypto.randomUuid(),
): Promise<OfferRow> {
  const response = await postCounter(offerId, { amount_am: amountAm }, key);
  expect(response.status).toBe(201);
  const body = (await response.json()) as CounterBody;
  return readOffer(body.data.offer.id);
}

async function editListing(listingId: string, body: Record<string, unknown>): Promise<ListingRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}`, {
    method: "PATCH",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: body,
  });
  expect(response.status).toBe(200);
  return readListing(listingId);
}

async function editAsk(listingId: string, askAm: number): Promise<ListingRow> {
  return editListing(listingId, { ask_am: askAm });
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

describe("POST /api/v1/offers/:id/counter", () => {
  it("creates a 24h pending seller counter with the parent snapshot and no money movement", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const parentBefore = readOffer(offer.id);
    const listingBefore = readListing(listing.id);
    const ledgerBefore = ledgerSnapshot();
    const buyerBefore = balances(buyer.id);
    const now = harness.clock.now();

    const response = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT });
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterBody;
    expect(Object.keys(body.data).sort()).toEqual(["offer"]);

    const counter = readOffer(body.data.offer.id);
    expect(counter).toMatchObject({
      listingId: listing.id,
      buyerId: buyer.id,
      sellerId: seller.id,
      amountAm: COUNTER_AMOUNT,
      shippingAm: SHIPPING,
      feeAm: 0,
      kind: "SELLER_COUNTER",
      parentOfferId: offer.id,
      status: "PENDING",
      expiresAt: now + COUNTER_TTL_MS,
      respondedAt: null,
      createdAt: now,
    });
    expect(counter.listingSnapshotJson).toBe(parentBefore.listingSnapshotJson);
    expectOfferDetail(body.data.offer, counter, null);
    expect(body.data.offer.kind).toBe("seller_counter");
    expect(body.data.offer.status).toBe("pending");
    expect(body.data.offer.parent_offer_id).toBe(offer.id);
    expect(body.data.offer.fee_am).toBe(0);
    expect(body.data.offer.hold_am).toBe(COUNTER_AMOUNT + SHIPPING);

    const parentAfter = readOffer(offer.id);
    expect(parentAfter).toMatchObject({ status: "COUNTERED", respondedAt: now });
    expect({
      ...parentAfter,
      status: parentBefore.status,
      respondedAt: parentBefore.respondedAt,
      updatedAt: parentBefore.updatedAt,
    }).toEqual(parentBefore);
    expect(readListing(listing.id)).toEqual(listingBefore);

    expect(ledgerSnapshot()).toEqual(ledgerBefore);
    expect(balances(buyer.id)).toEqual(buyerBefore);
    expect(transactionsFor(counter.id)).toEqual([]);
  });

  it("copies the original immutable listing snapshot instead of the edited listing", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing({ title: "Titre d'origine" });
    const offer = await createOfferThroughApi(listing.id);
    const parentBefore = readOffer(offer.id);
    const edited = await editListing(listing.id, { title: "Titre modifié après l'offre" });
    expect(edited.title).toBe("Titre modifié après l'offre");

    const response = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT });
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterBody;
    const counter = readOffer(body.data.offer.id);

    expect(counter.listingSnapshotJson).toBe(parentBefore.listingSnapshotJson);
    expect(body.data.offer.listing).toMatchObject({ title: "Titre d'origine" });
    expect(body.data.offer.listing_title).toBe("Titre d'origine");
    expect(JSON.stringify(body)).not.toContain("Titre modifié après l'offre");
  });

  it("accepts a counter equal to the current ask after a price drop", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing({ priceDropEnabled: 1 });
    const offer = await createOfferThroughApi(listing.id);
    const dropped = readListing(listing.id);
    expect(dropped.askAm).toBe(ASK - AM);

    const response = await postCounter(offer.id, { amount_am: dropped.askAm });
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterBody;
    expect(readOffer(body.data.offer.id).amountAm).toBe(dropped.askAm);
  });

  it.each([
    ["equal to the original offer", { amount_am: OFFER_AMOUNT }],
    ["below the original offer", { amount_am: OFFER_AMOUNT - AM }],
    ["above the current ask", { amount_am: ASK + 1 }],
    ["zero", { amount_am: 0 }],
    ["negative", { amount_am: -AM }],
    ["non-integer", { amount_am: COUNTER_AMOUNT + 0.5 }],
    ["a string", { amount_am: "45000" }],
    ["missing", {}],
  ] as ReadonlyArray<readonly [string, unknown]>)(
    "rejects an amount %s with 422 and no side effects",
    async (_label, body) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      const before = rowsSnapshot([offer.id], listing.id);

      await expectError(await postCounter(offer.id, body), 422, "VALIDATION_ERROR");

      expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
    },
  );

  it("rejects a counter above the current ask after a price drop with 422", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing({ priceDropEnabled: 1 });
    const offer = await createOfferThroughApi(listing.id);
    const dropped = readListing(listing.id);
    const before = rowsSnapshot([offer.id], listing.id);

    await expectError(
      await postCounter(offer.id, { amount_am: dropped.askAm + 1 }),
      422,
      "VALIDATION_ERROR",
    );

    expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
  });

  it("allows the seller to counter while the listing is PAUSED", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    await pauseListing(listing.id);

    const response = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT });
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterBody;

    expect(readListing(listing.id).status).toBe("PAUSED");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(body.data.offer.status).toBe("pending");
  });

  it.each(["EXPIRED", "SOLD", "REMOVED"] as const)(
    "refuses to counter on a %s listing with 409 and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      harness.client.db.update(listings).set({ status }).where(eq(listings.id, listing.id)).run();
      const before = rowsSnapshot([offer.id], listing.id);

      await expectError(
        await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }),
        409,
        "CONFLICT",
      );

      expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
      expect(readOffer(offer.id).status).toBe("PENDING");
    },
  );

  it("refuses to counter once the ACTIVE listing is past its expiry", async () => {
    fundAm(buyer, 60_000);
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offer = await createOfferThroughApi(listing.id);
    const ledgerBefore = ledgerSnapshot();
    const buyerBefore = balances(buyer.id);
    harness.setRealNow(listingExpiry + 1);

    await expectError(await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }), 409, "CONFLICT");

    expect(readListing(listing.id).status).toBe("EXPIRED");
    expect(readOffer(offer.id).status).toBe("PENDING");
    expect(countRows(harness.client, "offers")).toBe(1);
    expect(ledgerSnapshot()).toEqual(ledgerBefore);
    expect(balances(buyer.id)).toEqual(buyerBefore);
  });

  it("refuses to counter a seller counter with 409 and no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(
      await postCounter(counter.id, { amount_am: COUNTER_AMOUNT + AM }),
      409,
      "CONFLICT",
    );

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
  });

  it.each(["WITHDRAWN", "REJECTED", "EXPIRED", "ACCEPTED", "CANCELLED"] as const)(
    "refuses to counter a %s original offer with 409 and no side effects",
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

      await expectError(
        await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }),
        409,
        "CONFLICT",
      );

      expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
    },
  );

  it("refuses a second counter of an already COUNTERED offer with 409 and no second row", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(
      await postCounter(offer.id, { amount_am: COUNTER_AMOUNT + AM }),
      409,
      "CONFLICT",
    );

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
  });

  it("returns 404 for an unknown offer with no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const before = rowsSnapshot([offer.id], listing.id);

    await expectError(
      await postCounter(harness.crypto.randomUuid(), { amount_am: COUNTER_AMOUNT }),
      404,
      "NOT_FOUND",
    );

    expect(rowsSnapshot([offer.id], listing.id)).toEqual(before);
  });

  it("replays the stored 201 for the same key and payload without a second counter", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CounterBody;
    const afterFirst = rowsSnapshot([offer.id, firstBody.data.offer.id], listing.id);

    const replay = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, key);
    expect(replay.status).toBe(201);
    expect((await replay.json()) as CounterBody).toEqual(firstBody);
    expect(rowsSnapshot([offer.id, firstBody.data.offer.id], listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "offers")).toBe(2);
  });

  it("rejects the same key with a different amount as 409 IDEMPOTENCY_CONFLICT", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CounterBody;
    const afterFirst = rowsSnapshot([offer.id, firstBody.data.offer.id], listing.id);

    await expectError(
      await postCounter(offer.id, { amount_am: COUNTER_AMOUNT + AM }, key),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    expect(rowsSnapshot([offer.id, firstBody.data.offer.id], listing.id)).toEqual(afterFirst);
  });

  it("does not rate-limit repeated counter creations", async () => {
    const targets = Array.from({ length: 11 }, () => {
      const listing = addListing();
      const offer = createOfferRow(harness.client, {
        listing,
        buyer,
        amount: OFFER_AMOUNT,
        now: harness.clock.now(),
      });
      return { listing, offer };
    });

    for (const [index, target] of targets.entries()) {
      const response = await postCounter(target.offer.id, { amount_am: COUNTER_AMOUNT });
      expect(response.status, `counter ${index + 1}`).toBe(201);
    }

    expect(countRows(harness.client, "offers")).toBe(22);
    for (const target of targets) {
      expect(readOffer(target.offer.id).status).toBe("COUNTERED");
    }
  });
});

describe("POST /api/v1/offers/:id/counter-accept", () => {
  it("adds the difference, escrows the target hold, creates one funded order, and sells the listing", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const parentBefore = readOffer(offer.id);
    const listingBefore = readListing(listing.id);
    const buyerBefore = balances(buyer.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterAcceptBody;
    expect(Object.keys(body.data).sort()).toEqual(["order"]);
    expect(Object.keys(body.data.order).sort()).toEqual(ORDER_KEYS);

    const order = readOrderByOfferId(counter.id);
    if (order === undefined) {
      throw new Error("expected a funded order for the accepted counter");
    }
    expect(body.data.order).toEqual(expectedOrder(order));
    expect(body.data.order.id).toMatch(UUID_RE);
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: counter.id,
      buyer_id: buyer.id,
      seller_id: seller.id,
      item_price_am: COUNTER_AMOUNT,
      shipping_am: SHIPPING,
      total_am: COUNTER_AMOUNT + SHIPPING,
      fee_am: OFFER_FEE,
      status: "funded",
      ship_by_at: addBusinessDays(now, 3),
      created_at: now,
    });
    expect(order).toMatchObject({
      status: "FUNDED",
      itemPriceAm: COUNTER_AMOUNT,
      shippingAm: SHIPPING,
      totalAm: COUNTER_AMOUNT + SHIPPING,
      feeAm: OFFER_FEE,
      shipByAt: addBusinessDays(now, 3),
      createdAt: now,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("default_address");
    expect(countRows(harness.client, "orders")).toBe(1);

    expect(readOffer(counter.id)).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    expect(readOffer(offer.id)).toEqual(parentBefore);
    const listingAfter = readListing(listing.id);
    expect(listingAfter).toMatchObject({ status: "SOLD", soldAt: now });
    expect({
      ...listingAfter,
      status: listingBefore.status,
      soldAt: listingBefore.soldAt,
      updatedAt: listingBefore.updatedAt,
    }).toEqual(listingBefore);

    const difference = COUNTER_AMOUNT - OFFER_AMOUNT;
    const targetHold = COUNTER_AMOUNT + SHIPPING;
    expectSettlementTypes(counter.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);
    expectHoldDifference(counter.id, buyer.id, difference);
    expectHoldToEscrow(counter.id, buyer.id, targetHold);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 2,
      entries: ledgerBefore.entries + 4,
    });
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable - difference,
      amHeld: 0,
    });
  });

  it("uses min(counter, current ask) and releases the excess when the ask drops below the original offer", async () => {
    fundAm(buyer, 60_000);
    fundAm(seller, 1_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    await editAsk(listing.id, OFFER_AMOUNT - AM);
    const buyerBefore = balances(buyer.id);

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterAcceptBody;
    const contract = OFFER_AMOUNT - AM;
    const targetHold = contract + SHIPPING;
    const excess = OFFER_HOLD - targetHold;
    expect(excess).toBe(AM);

    const order = readOrderByOfferId(counter.id);
    if (order === undefined) {
      throw new Error("expected a funded order for the accepted counter");
    }
    expect(body.data.order).toMatchObject({
      item_price_am: contract,
      shipping_am: SHIPPING,
      total_am: targetHold,
      fee_am: OFFER_FEE,
      status: "funded",
    });
    expect(order.totalAm).toBe(contract + SHIPPING);

    expectSettlementTypes(counter.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);
    expectHoldDifference(counter.id, buyer.id, -excess);
    expectHoldToEscrow(counter.id, buyer.id, targetHold);
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable + excess,
      amHeld: 0,
    });
    expect(readListing(listing.id).status).toBe("SOLD");
  });

  it("posts no difference transaction when the contract price equals the original offer", async () => {
    fundAm(buyer, 60_000);
    fundAm(seller, 1_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    await editAsk(listing.id, OFFER_AMOUNT);
    const buyerBefore = balances(buyer.id);

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as CounterAcceptBody;

    const order = readOrderByOfferId(counter.id);
    if (order === undefined) {
      throw new Error("expected a funded order for the accepted counter");
    }
    expect(body.data.order).toMatchObject({
      item_price_am: OFFER_AMOUNT,
      total_am: OFFER_HOLD,
      status: "funded",
    });
    expectSettlementTypes(counter.id, ["OFFER_HOLD_TO_ESCROW"]);
    expectHoldToEscrow(counter.id, buyer.id, OFFER_HOLD);
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amHeld: 0,
    });
    expect(balances(buyer.id).amAvailable).toBe(buyerBefore.amAvailable);
  });

  it("returns 409 INSUFFICIENT_FUNDS when the buyer is one minor unit short and keeps the counter pending", async () => {
    // 400 AM offer + 30 AM shipping + 2 AM fee need 432 AM. Funding 481.99 AM leaves
    // 49.99 AM available after the offer, one minor unit short of the 50 AM difference.
    fundAm(buyer, 48_199);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);
    expect(balances(buyer.id)).toMatchObject({ amAvailable: 4_999, amHeld: OFFER_HOLD });

    await expectError(await postCounterAccept(counter.id), 409, "INSUFFICIENT_FUNDS");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
    expect(readOffer(counter.id).status).toBe("PENDING");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(readListing(listing.id).status).toBe("ACTIVE");
    expect(countRows(harness.client, "orders")).toBe(0);
  });

  it("allows accepting while the listing is PAUSED", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    await pauseListing(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const now = harness.clock.now();

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);

    expect(readOffer(counter.id).status).toBe("ACCEPTED");
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expect(countRows(harness.client, "orders")).toBe(1);
  });

  it("allows accepting after the listing expired because counters keep their own 24h window", async () => {
    fundAm(buyer, 60_000);
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    harness.setRealNow(listingExpiry + HOUR_MS);
    const now = harness.clock.now();

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);

    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });
    expect(readOffer(counter.id).status).toBe("ACCEPTED");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(countRows(harness.client, "orders")).toBe(1);
  });

  it.each(["SOLD", "REMOVED"] as const)(
    "refuses to accept on a %s listing with 409 and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      const counter = await createCounterThroughApi(offer.id);
      harness.client.db.update(listings).set({ status }).where(eq(listings.id, listing.id)).run();
      const before = rowsSnapshot([offer.id, counter.id], listing.id);

      await expectError(await postCounterAccept(counter.id), 409, "CONFLICT");

      expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
      expect(countRows(harness.client, "orders")).toBe(0);
    },
  );

  it("refuses to accept an original buyer offer with 409 and no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(await postCounterAccept(offer.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
  });

  it.each(["REJECTED", "EXPIRED", "CANCELLED", "ACCEPTED"] as const)(
    "refuses to accept a %s counter with 409 and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      const counter = await createCounterThroughApi(offer.id);
      harness.client.db.update(offers).set({ status }).where(eq(offers.id, counter.id)).run();
      const before = rowsSnapshot([offer.id, counter.id], listing.id);

      await expectError(await postCounterAccept(counter.id), 409, "CONFLICT");

      expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
    },
  );

  it("cancels every other pending buyer offer and seller counter with one release and one 1 AM credit each", async () => {
    const otherBuyerA = createKycUser(harness.client, {
      email: "offer-counters-other-buyer-a@example.com",
    });
    const otherBuyerASession = createAuthSession(harness, otherBuyerA);
    const otherBuyerB = createKycUser(harness.client, {
      email: "offer-counters-other-buyer-b@example.com",
    });
    const otherBuyerBSession = createAuthSession(harness, otherBuyerB);
    fundAm(buyer, 60_000);
    fundAm(otherBuyerA, 60_000);
    fundAm(otherBuyerB, 60_000);

    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const otherOffer = await createOfferThroughApi(listing.id, 41_000, otherBuyerASession);
    const otherParent = await createOfferThroughApi(listing.id, 42_000, otherBuyerBSession);
    const otherCounter = await createCounterThroughApi(otherParent.id, 46_000);
    const otherParentBefore = readOffer(otherParent.id);
    const now = harness.clock.now();
    const ledgerBefore = ledgerSnapshot();

    const response = await postCounterAccept(counter.id);
    expect(response.status).toBe(201);

    // The accepted counter and its parent are the only rows left out of the cancellation.
    expect(readOffer(counter.id)).toMatchObject({ status: "ACCEPTED", respondedAt: now });
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(readOffer(otherOffer.id)).toMatchObject({
      status: "CANCELLED",
      respondedAt: now,
    });
    expect(readOffer(otherCounter.id)).toMatchObject({
      status: "CANCELLED",
      respondedAt: now,
    });
    expect(readOffer(otherParent.id)).toEqual(otherParentBefore);
    expect(readListing(listing.id)).toMatchObject({ status: "SOLD", soldAt: now });

    const otherOfferHold = otherOffer.amountAm + otherOffer.shippingAm;
    const otherCounterHold = otherParent.amountAm + otherParent.shippingAm;
    expectSettlementTypes(otherOffer.id, ["OFFER_HOLD_RELEASE", "FEE_CREDIT"]);
    expectHoldRelease(otherOffer.id, otherBuyerA.id, otherOfferHold);
    expectFeeCredit(otherOffer.id, otherBuyerA.id, CANCELLED_CREDIT);
    expectSettlementTypes(otherCounter.id, ["OFFER_HOLD_RELEASE", "FEE_CREDIT"]);
    expectHoldRelease(otherCounter.id, otherBuyerB.id, otherCounterHold);
    expectFeeCredit(otherCounter.id, otherBuyerB.id, CANCELLED_CREDIT);
    expectSettlementTypes(counter.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);

    // The accepted pair is not cancelled and the countered parent has no release.
    expectSettlementTypes(offer.id, []);
    expectSettlementTypes(otherParent.id, []);

    expect(balances(otherBuyerA.id)).toMatchObject({ amHeld: 0 });
    expect(balances(otherBuyerB.id)).toMatchObject({ amHeld: 0 });
    expect(balances(buyer.id).amHeld).toBe(0);
    expect(countRows(harness.client, "orders")).toBe(1);
    // difference + escrow + two cancellations x (release + credit)
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 6,
      entries: ledgerBefore.entries + 12,
    });
  });

  it("replays the stored 201 for the same key without a second order or movement", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const key = harness.crypto.randomUuid();

    const first = await postCounterAccept(counter.id, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CounterAcceptBody;
    const afterFirst = rowsSnapshot([offer.id, counter.id], listing.id);

    const replay = await postCounterAccept(counter.id, key);
    expect(replay.status).toBe(201);
    expect((await replay.json()) as CounterAcceptBody).toEqual(firstBody);
    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "orders")).toBe(1);
    expectSettlementTypes(counter.id, ["OFFER_HOLD_DIFFERENCE", "OFFER_HOLD_TO_ESCROW"]);
  });

  it("refuses a second accept with a new key as 409 and no extra order or movement", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);

    const first = await postCounterAccept(counter.id);
    expect(first.status).toBe(201);
    const afterFirst = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(await postCounterAccept(counter.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "orders")).toBe(1);
  });
});

describe("POST /api/v1/offers/:id/counter-reject", () => {
  it("releases the parent hold, credits exactly 1 AM, rejects the counter, and leaves the listing alone", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const parentBefore = readOffer(offer.id);
    const listingBefore = readListing(listing.id);
    const buyerBefore = balances(buyer.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postCounterReject(counter.id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as CounterRejectBody;
    expect(Object.keys(body.data).sort()).toEqual(["credited_am", "hold_released_am", "offer"]);
    expect(body.data.hold_released_am).toBe(OFFER_HOLD);
    expect(body.data.credited_am).toBe(REJECT_CREDIT);

    const stored = readOffer(counter.id);
    expect(stored.status).toBe("REJECTED");
    expect(stored.respondedAt).toBe(now);
    expectOfferDetail(body.data.offer, stored, null);
    expect(body.data.offer).toMatchObject({
      kind: "seller_counter",
      status: "rejected",
      parent_offer_id: offer.id,
      fee_am: 0,
      hold_am: COUNTER_AMOUNT + SHIPPING,
    });

    expect(readOffer(offer.id)).toEqual(parentBefore);
    expect(readListing(listing.id)).toEqual(listingBefore);
    expectSettlementTypes(counter.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(counter.id, buyer.id, OFFER_HOLD);
    expectFeeCredit(counter.id, buyer.id, REJECT_CREDIT);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBefore.transactions + 2,
      entries: ledgerBefore.entries + 4,
    });
    expect(balances(buyer.id)).toEqual({
      ...buyerBefore,
      amAvailable: buyerBefore.amAvailable + OFFER_HOLD + REJECT_CREDIT,
      amHeld: 0,
    });
    expect(countRows(harness.client, "orders")).toBe(0);
  });

  it("allows rejecting a counter after the listing expired within the counter window", async () => {
    fundAm(buyer, 60_000);
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    harness.setRealNow(listingExpiry + HOUR_MS);

    const response = await postCounterReject(counter.id);
    expect(response.status).toBe(200);

    expect(readListing(listing.id).status).toBe("EXPIRED");
    expect(readOffer(counter.id).status).toBe("REJECTED");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(balances(buyer.id).amHeld).toBe(0);
    expect(countRows(harness.client, "orders")).toBe(0);
  });

  it("replays the stored 200 for the same key without a second release or credit", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const key = harness.crypto.randomUuid();

    const first = await postCounterReject(counter.id, key);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as CounterRejectBody;
    const afterFirst = rowsSnapshot([offer.id, counter.id], listing.id);

    const replay = await postCounterReject(counter.id, key);
    expect(replay.status).toBe(200);
    expect((await replay.json()) as CounterRejectBody).toEqual(firstBody);
    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterFirst);
    expectSettlementTypes(counter.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
  });

  it("refuses a second reject with a new key as 409 and no extra movement", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);

    const first = await postCounterReject(counter.id);
    expect(first.status).toBe(200);
    const afterFirst = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(await postCounterReject(counter.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterFirst);
  });

  it("refuses to reject an original buyer offer with 409 and no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(await postCounterReject(offer.id), 409, "CONFLICT");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
  });

  it.each(["REJECTED", "EXPIRED", "CANCELLED", "ACCEPTED"] as const)(
    "refuses to reject a %s counter with 409 and no side effects",
    async (status) => {
      fundAm(buyer, 60_000);
      const listing = addListing();
      const offer = await createOfferThroughApi(listing.id);
      const counter = await createCounterThroughApi(offer.id);
      harness.client.db.update(offers).set({ status }).where(eq(offers.id, counter.id)).run();
      const before = rowsSnapshot([offer.id, counter.id], listing.id);

      await expectError(await postCounterReject(counter.id), 409, "CONFLICT");

      expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
    },
  );

  it("returns 404 for an unknown counter with no side effects", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const before = rowsSnapshot([offer.id, counter.id], listing.id);

    await expectError(await postCounterReject(harness.crypto.randomUuid()), 404, "NOT_FOUND");

    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(before);
  });
});

describe("counter expiry", () => {
  it("expires exactly at 24h with one hold release and a 1 AM credit, then refuses accept and reject", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const counter = await createCounterThroughApi(offer.id);
    const counterExpiry = counter.expiresAt;
    expect(counterExpiry).toBe(counter.createdAt + COUNTER_TTL_MS);
    const parentBefore = readOffer(offer.id);
    const listingBefore = readListing(listing.id);
    const buyerBeforeExpiry = balances(buyer.id);

    harness.setRealNow(counterExpiry - 1);
    const beforeBoundary = await request(harness.app, `/api/v1/offers/${counter.id}`, {
      cookies: buyerSession.cookies,
    });
    expect(beforeBoundary.status).toBe(200);
    const beforeBody = (await beforeBoundary.json()) as { data: { offer: { status: string } } };
    expect(beforeBody.data.offer.status).toBe("pending");
    expect(readOffer(counter.id).status).toBe("PENDING");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expect(balances(buyer.id)).toEqual(buyerBeforeExpiry);
    expectSettlementTypes(counter.id, []);

    harness.setRealNow(counterExpiry);
    const ledgerBeforeExpiry = ledgerSnapshot();
    const atBoundary = await request(harness.app, `/api/v1/offers/${counter.id}`, {
      cookies: buyerSession.cookies,
    });
    expect(atBoundary.status).toBe(200);
    const atBody = (await atBoundary.json()) as { data: { offer: { status: string } } };
    expect(atBody.data.offer.status).toBe("expired");

    const expired = readOffer(counter.id);
    expect(expired.status).toBe("EXPIRED");
    expect(expired.respondedAt).toBe(counterExpiry);
    expect(readOffer(offer.id)).toEqual(parentBefore);
    expect(readListing(listing.id)).toEqual(listingBefore);

    expectSettlementTypes(counter.id, ["FEE_CREDIT", "OFFER_HOLD_RELEASE"]);
    expectHoldRelease(counter.id, buyer.id, OFFER_HOLD);
    expectFeeCredit(counter.id, buyer.id, REJECT_CREDIT);
    expect(ledgerSnapshot()).toEqual({
      transactions: ledgerBeforeExpiry.transactions + 2,
      entries: ledgerBeforeExpiry.entries + 4,
    });
    expect(balances(buyer.id)).toEqual({
      ...buyerBeforeExpiry,
      amAvailable: buyerBeforeExpiry.amAvailable + OFFER_HOLD + REJECT_CREDIT,
      amHeld: 0,
    });

    const afterExpiry = rowsSnapshot([offer.id, counter.id], listing.id);
    await expectError(await postCounterAccept(counter.id), 409, "CONFLICT");
    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterExpiry);

    await expectError(await postCounterReject(counter.id), 409, "CONFLICT");
    expect(rowsSnapshot([offer.id, counter.id], listing.id)).toEqual(afterExpiry);
    expect(countRows(harness.client, "orders")).toBe(0);
  });
});
