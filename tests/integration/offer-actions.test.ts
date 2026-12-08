import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerTransactions, listings, offers } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  type OfferStatus,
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

// M5-03 offer withdraw, reject, and expiry contract (manager-defined, PLAN.md §3 D-11,
// D-12, D-26; §4.3, §4.4, §5.3, §5.7, §6.3, §8.1, §8.3; docs/API.md §1.4, §1.6, §7):
// - POST /api/v1/offers/:id/withdraw is the buyer's original PENDING buyer offer only.
//   It releases the full amount + shipping hold, credits exactly 1 AM from platform
//   revenue, sets the status WITHDRAWN and responded_at = now, and returns the offer
//   detail plus hold_released_am and credited_am. The listing offer_count and ask do
//   not change. The buyer's net cost is exactly 1 AM.
// - POST /api/v1/offers/:id/reject is the seller's original PENDING buyer offer only.
//   It has the same ledger/credit/response with status REJECTED. The listing may be
//   ACTIVE, PAUSED, or EXPIRED inside the 24-hour grace. SOLD, REMOVED, and offers past
//   the grace are CONFLICT with no movement.
// - Both actions are CSRF-protected and require a UUID Idempotency-Key. Same key + same
//   request replays the stored 200 without a second movement; a second action with a new
//   key is 409 CONFLICT with no extra movement. Keys are scoped per endpoint.
// - A PENDING buyer offer whose expires_at <= now becomes EXPIRED on the next request
//   through the lazy sweep, releasing the hold and crediting exactly 2 AM. Withdraw or
//   reject afterwards is 409 CONFLICT and never credits twice.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Offers are created through the real M5-01 route for
// the acceptance paths; factory rows with real ledger holds are preconditions only for
// forbidden transitions. No domain, service, or database mock.

const AM = 100;
const WITHDRAW_CREDIT = 1 * AM;
const REJECT_CREDIT = 1 * AM;
const EXPIRY_CREDIT = 2 * AM;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const OFFER_AMOUNT = 40_000;
const OFFER_HOLD = OFFER_AMOUNT + 3_000;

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

type OfferAction = "withdraw" | "reject";

type OfferActionDetail = {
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

type OfferActionBody = {
  data: {
    offer: OfferActionDetail;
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

type CallAuth = {
  session: AuthSessionCookies | null;
  cookies?: Record<string, string | undefined>;
  csrf?: string | null;
  origin?: string;
};

type LedgerTransactionRow = typeof ledgerTransactions.$inferSelect;
type LedgerLine = ReturnType<typeof ledgerLinesForTransaction>[number];

type LedgerSnapshot = {
  transactions: number;
  entries: number;
};

type StateSnapshot = {
  offer: OfferRow;
  listing: ListingRow;
  transactions: number;
  entries: number;
  buyerBalances: ReturnType<typeof getWalletBalances>;
  sellerBalances: ReturnType<typeof getWalletBalances>;
};

const NON_PENDING_STATUSES: readonly OfferStatus[] = [
  "WITHDRAWN",
  "REJECTED",
  "EXPIRED",
  "ACCEPTED",
  "COUNTERED",
  "CANCELLED",
];

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offer-actions-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-actions-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  fundAm(buyer, 60_000);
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
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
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

function balances(userId: string): ReturnType<typeof getWalletBalances> {
  return getWalletBalances(harness.client, userId);
}

function ledgerSnapshot(): LedgerSnapshot {
  return {
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
  };
}

function snapshotState(offerId: string, listingId: string): StateSnapshot {
  return {
    offer: readOffer(offerId),
    listing: readListing(listingId),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    buyerBalances: balances(buyer.id),
    sellerBalances: balances(seller.id),
  };
}

function offerTransactions(offerId: string): LedgerTransactionRow[] {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, offerId))
    .all();
}

function actionTransactions(offerId: string): LedgerTransactionRow[] {
  return offerTransactions(offerId).filter(
    (transaction) => transaction.type === "OFFER_HOLD_RELEASE" || transaction.type === "FEE_CREDIT",
  );
}

async function createOfferThroughApi(
  listingId: string,
  amountAm = OFFER_AMOUNT,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function postAction(
  action: OfferAction,
  offerId: string,
  auth: CallAuth,
  options: { key?: string | null; json?: unknown } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, `/api/v1/offers/${offerId}/${action}`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    ...(options.json === undefined ? {} : { json: options.json }),
  });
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

function expectedDetail(row: OfferRow): OfferActionDetail {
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
    counter_offer_id: null,
    buyer_id: row.buyerId,
    seller_id: row.sellerId,
    parent_offer_id: row.parentOfferId,
    responded_at: row.respondedAt,
    listing: snapshot,
  };
}

function expectOfferDetail(detail: OfferActionDetail, stored: OfferRow): void {
  expect(Object.keys(detail).sort()).toEqual(DETAIL_KEYS);
  expect(detail).toEqual(expectedDetail(stored));
}

function expectLine(lines: readonly LedgerLine[], expected: Partial<LedgerLine>): void {
  expect(lines).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
}

function expectBalanced(lines: readonly LedgerLine[]): void {
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

/**
 * Pin the exact action movement: one OFFER_HOLD_RELEASE for the full hold and one
 * FEE_CREDIT for the documented amount, both referenced by the offer id, balanced.
 */
function expectActionLedger(
  offerId: string,
  buyerId: string,
  holdAm: number,
  creditAm: number,
  before: LedgerSnapshot,
): void {
  expect(countRows(harness.client, "ledger_transactions")).toBe(before.transactions + 2);
  expect(countRows(harness.client, "ledger_entries")).toBe(before.entries + 4);

  const transactions = actionTransactions(offerId);
  expect(transactions).toHaveLength(2);
  expect(transactions.map((transaction) => transaction.type).sort()).toEqual([
    "FEE_CREDIT",
    "OFFER_HOLD_RELEASE",
  ]);
  for (const transaction of transactions) {
    expect(transaction.referenceType).toBe("OFFER");
    expect(transaction.referenceId).toBe(offerId);
  }

  const release = transactions.find((transaction) => transaction.type === "OFFER_HOLD_RELEASE");
  const credit = transactions.find((transaction) => transaction.type === "FEE_CREDIT");
  if (release === undefined || credit === undefined) {
    throw new Error("expected an OFFER_HOLD_RELEASE and a FEE_CREDIT transaction");
  }

  const releaseLines = ledgerLinesForTransaction(harness.client, release.id);
  expect(releaseLines).toHaveLength(2);
  expectLine(releaseLines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount: holdAm,
  });
  expectLine(releaseLines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_HELD",
    currency: "AM",
    amount: -holdAm,
  });
  expectBalanced(releaseLines);

  const creditLines = ledgerLinesForTransaction(harness.client, credit.id);
  expect(creditLines).toHaveLength(2);
  expectLine(creditLines, {
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_REVENUE",
    currency: "AM",
    amount: -creditAm,
  });
  expectLine(creditLines, {
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount: creditAm,
  });
  expectBalanced(creditLines);
}

describe("POST /api/v1/offers/:id/withdraw", () => {
  it("releases the full hold, credits exactly 1 AM, and returns the offer detail", async () => {
    const listing = addListing();
    const availableBeforeOffer = balances(buyer.id).amAvailable;
    const offer = await createOfferThroughApi(listing.id);
    const listingBeforeAction = readListing(listing.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postAction("withdraw", offer.id, { session: buyerSession });
    expect(response.status).toBe(200);
    const body = (await response.json()) as OfferActionBody;
    expect(Object.keys(body.data).sort()).toEqual(["credited_am", "hold_released_am", "offer"]);
    expect(body.data.hold_released_am).toBe(OFFER_HOLD);
    expect(body.data.credited_am).toBe(WITHDRAW_CREDIT);

    const stored = readOffer(offer.id);
    expect(stored.status).toBe("WITHDRAWN");
    expect(stored.respondedAt).toBe(now);
    expectOfferDetail(body.data.offer, stored);
    expect(body.data.offer.status).toBe("withdrawn");

    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, WITHDRAW_CREDIT, ledgerBefore);

    const after = balances(buyer.id);
    expect(after.amHeld).toBe(0);
    // The 2 AM fee minus the 1 AM credit: the buyer's net cost is exactly 1 AM.
    expect(after.amAvailable).toBe(availableBeforeOffer - WITHDRAW_CREDIT);

    const listingAfter = readListing(listing.id);
    expect(listingAfter.offerCount).toBe(listingBeforeAction.offerCount);
    expect(listingAfter.askAm).toBe(listingBeforeAction.askAm);
  });

  it("returns the stored response on an idempotent replay without a second movement", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postAction("withdraw", offer.id, { session: buyerSession }, { key });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as OfferActionBody;
    const afterFirst = snapshotState(offer.id, listing.id);

    const replay = await postAction("withdraw", offer.id, { session: buyerSession }, { key });
    expect(replay.status).toBe(200);
    expect((await replay.json()) as OfferActionBody).toEqual(firstBody);
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);
    expect(actionTransactions(offer.id)).toHaveLength(2);
  });

  it("refuses a second withdraw with a new key as 409 CONFLICT and no extra movement", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);

    const first = await postAction("withdraw", offer.id, { session: buyerSession });
    expect(first.status).toBe(200);
    const afterFirst = snapshotState(offer.id, listing.id);

    await expectError(
      await postAction("withdraw", offer.id, { session: buyerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);

    await expectError(
      await postAction("reject", offer.id, { session: sellerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);
  });

  it.each(NON_PENDING_STATUSES)(
    "refuses to withdraw a %s offer with 409 CONFLICT and no movement",
    async (status) => {
      const listing = addListing();
      const offer = createOffer(harness.client, {
        listing,
        buyer,
        status,
        now: harness.clock.now(),
      });
      postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
      const before = snapshotState(offer.id, listing.id);

      await expectError(
        await postAction("withdraw", offer.id, { session: buyerSession }),
        409,
        "CONFLICT",
      );
      expect(snapshotState(offer.id, listing.id)).toEqual(before);
    },
  );

  it("refuses to withdraw a seller counter with 409 CONFLICT and no movement", async () => {
    const listing = addListing();
    const parent = await createOfferThroughApi(listing.id);
    const counter = createOffer(harness.client, {
      listing,
      parentOffer: parent,
      now: harness.clock.now(),
    });
    expect(counter.kind).toBe("SELLER_COUNTER");
    const before = snapshotState(counter.id, listing.id);

    await expectError(
      await postAction("withdraw", counter.id, { session: buyerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(counter.id, listing.id)).toEqual(before);
  });
});

describe("POST /api/v1/offers/:id/reject", () => {
  it("releases the full hold, credits exactly 1 AM, and returns the offer detail", async () => {
    const listing = addListing();
    const availableBeforeOffer = balances(buyer.id).amAvailable;
    const offer = await createOfferThroughApi(listing.id);
    const listingBeforeAction = readListing(listing.id);
    const ledgerBefore = ledgerSnapshot();
    const now = harness.clock.now();

    const response = await postAction("reject", offer.id, { session: sellerSession });
    expect(response.status).toBe(200);
    const body = (await response.json()) as OfferActionBody;
    expect(Object.keys(body.data).sort()).toEqual(["credited_am", "hold_released_am", "offer"]);
    expect(body.data.hold_released_am).toBe(OFFER_HOLD);
    expect(body.data.credited_am).toBe(REJECT_CREDIT);

    const stored = readOffer(offer.id);
    expect(stored.status).toBe("REJECTED");
    expect(stored.respondedAt).toBe(now);
    expectOfferDetail(body.data.offer, stored);
    expect(body.data.offer.status).toBe("rejected");

    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, REJECT_CREDIT, ledgerBefore);

    const after = balances(buyer.id);
    expect(after.amHeld).toBe(0);
    expect(after.amAvailable).toBe(availableBeforeOffer - REJECT_CREDIT);

    const listingAfter = readListing(listing.id);
    expect(listingAfter.offerCount).toBe(listingBeforeAction.offerCount);
    expect(listingAfter.askAm).toBe(listingBeforeAction.askAm);
  });

  it("returns the stored response on an idempotent replay without a second movement", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postAction("reject", offer.id, { session: sellerSession }, { key });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as OfferActionBody;
    const afterFirst = snapshotState(offer.id, listing.id);

    const replay = await postAction("reject", offer.id, { session: sellerSession }, { key });
    expect(replay.status).toBe(200);
    expect((await replay.json()) as OfferActionBody).toEqual(firstBody);
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);
    expect(actionTransactions(offer.id)).toHaveLength(2);
  });

  it("refuses a second reject with a new key as 409 CONFLICT and no extra movement", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);

    const first = await postAction("reject", offer.id, { session: sellerSession });
    expect(first.status).toBe(200);
    const afterFirst = snapshotState(offer.id, listing.id);

    await expectError(
      await postAction("reject", offer.id, { session: sellerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);

    await expectError(
      await postAction("withdraw", offer.id, { session: buyerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);
  });

  it("allows the seller to reject while the listing is PAUSED", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);

    const pause = await request(harness.app, `/api/v1/listings/${listing.id}/pause`, {
      method: "POST",
      cookies: sellerSession.cookies,
      csrf: sellerSession.csrfToken,
      headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    });
    expect(pause.status).toBe(200);
    const paused = readListing(listing.id);
    expect(paused.status).toBe("PAUSED");
    const ledgerBefore = ledgerSnapshot();

    const response = await postAction("reject", offer.id, { session: sellerSession });
    expect(response.status).toBe(200);
    expect(readOffer(offer.id).status).toBe("REJECTED");
    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, REJECT_CREDIT, ledgerBefore);

    const listingAfter = readListing(listing.id);
    expect(listingAfter.status).toBe("PAUSED");
    expect(listingAfter.offerCount).toBe(paused.offerCount);
    expect(listingAfter.askAm).toBe(paused.askAm);
  });

  it("allows the seller to reject an offer during the 24h listing-expiry grace", async () => {
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const availableBeforeOffer = balances(buyer.id).amAvailable;
    const offer = await createOfferThroughApi(listing.id);
    const ledgerBefore = ledgerSnapshot();
    const now = listingExpiry + HOUR_MS;

    harness.setRealNow(now);

    const response = await postAction("reject", offer.id, { session: sellerSession });
    expect(response.status).toBe(200);
    const body = (await response.json()) as OfferActionBody;
    expect(body.data.credited_am).toBe(REJECT_CREDIT);

    const stored = readOffer(offer.id);
    expect(stored.status).toBe("REJECTED");
    expect(stored.respondedAt).toBe(now);
    expect(stored.expiresAt).toBe(listingExpiry + DAY_MS);
    expectOfferDetail(body.data.offer, stored);

    const expiredListing = readListing(listing.id);
    expect(expiredListing.status).toBe("EXPIRED");

    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, REJECT_CREDIT, ledgerBefore);
    expect(balances(buyer.id).amHeld).toBe(0);
    expect(balances(buyer.id).amAvailable).toBe(availableBeforeOffer - REJECT_CREDIT);
  });

  it("refuses to reject an offer past the listing grace with 409 and never credits twice", async () => {
    const listingExpiry = harness.clock.now() + HOUR_MS;
    const graceDeadline = listingExpiry + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const availableBeforeOffer = balances(buyer.id).amAvailable;
    const offer = await createOfferThroughApi(listing.id);
    const ledgerBefore = ledgerSnapshot();

    harness.setRealNow(graceDeadline);

    // The request sweeps first: it expires the listing and the clamped offer with a
    // 100% credit, then the reject is refused because the offer is no longer PENDING.
    await expectError(
      await postAction("reject", offer.id, { session: sellerSession }),
      409,
      "CONFLICT",
    );

    const stored = readOffer(offer.id);
    expect(stored.status).toBe("EXPIRED");
    expect(readListing(listing.id).status).toBe("EXPIRED");
    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, EXPIRY_CREDIT, ledgerBefore);

    const afterSweep = balances(buyer.id);
    expect(afterSweep.amHeld).toBe(0);
    // The 2 AM fee and the 2 AM expiry credit cancel: the buyer's net cost is zero.
    expect(afterSweep.amAvailable).toBe(availableBeforeOffer);

    const beforeRepeat = snapshotState(offer.id, listing.id);
    await expectError(
      await postAction("withdraw", offer.id, { session: buyerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(beforeRepeat);
  });

  it.each(["SOLD", "REMOVED"] as const)(
    "refuses to reject an offer on a %s listing with 409 and no movement",
    async (status) => {
      const listing = addListing({ expiresAt: harness.clock.now() + DAY_MS });
      const offer = createOffer(harness.client, {
        listing,
        buyer,
        now: harness.clock.now(),
      });
      postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
      // The offer was created while the listing was receivable, then the listing
      // reached a terminal status without cancelling it: the reject guard must hold.
      harness.client.db.update(listings).set({ status }).where(eq(listings.id, listing.id)).run();
      const before = snapshotState(offer.id, listing.id);

      await expectError(
        await postAction("reject", offer.id, { session: sellerSession }),
        409,
        "CONFLICT",
      );
      expect(snapshotState(offer.id, listing.id)).toEqual(before);
    },
  );

  it.each(NON_PENDING_STATUSES)(
    "refuses to reject a %s offer with 409 CONFLICT and no movement",
    async (status) => {
      const listing = addListing();
      const offer = createOffer(harness.client, {
        listing,
        buyer,
        status,
        now: harness.clock.now(),
      });
      postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
      const before = snapshotState(offer.id, listing.id);

      await expectError(
        await postAction("reject", offer.id, { session: sellerSession }),
        409,
        "CONFLICT",
      );
      expect(snapshotState(offer.id, listing.id)).toEqual(before);
    },
  );

  it("refuses to reject a seller counter with 409 CONFLICT and no movement", async () => {
    const listing = addListing();
    const parent = await createOfferThroughApi(listing.id);
    const counter = createOffer(harness.client, {
      listing,
      parentOffer: parent,
      now: harness.clock.now(),
    });
    expect(counter.kind).toBe("SELLER_COUNTER");
    const before = snapshotState(counter.id, listing.id);

    await expectError(
      await postAction("reject", counter.id, { session: sellerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(counter.id, listing.id)).toEqual(before);
  });
});

describe("offer expiry acceptance path", () => {
  it("expires on the next request with a 2 AM credit, then refuses withdraw and reject without a second credit", async () => {
    const listing = addListing({ expiresAt: harness.clock.now() + 7 * DAY_MS });
    const availableBeforeOffer = balances(buyer.id).amAvailable;
    const offer = await createOfferThroughApi(listing.id);
    const listingAfterCreation = readListing(listing.id);
    expect(balances(buyer.id).amHeld).toBe(OFFER_HOLD);
    const ledgerBefore = ledgerSnapshot();

    harness.setRealNow(offer.expiresAt);

    // Any request runs the lazy sweep before its handler. A read is enough.
    const detailResponse = await request(harness.app, `/api/v1/offers/${offer.id}`, {
      cookies: buyerSession.cookies,
    });
    expect(detailResponse.status).toBe(200);
    const detailBody = (await detailResponse.json()) as {
      data: { offer: { status: string } };
    };
    expect(detailBody.data.offer.status).toBe("expired");

    const expired = readOffer(offer.id);
    expect(expired.status).toBe("EXPIRED");
    expect(expired.respondedAt).toBe(offer.expiresAt);
    expectActionLedger(offer.id, buyer.id, OFFER_HOLD, EXPIRY_CREDIT, ledgerBefore);

    const afterExpiry = balances(buyer.id);
    expect(afterExpiry.amHeld).toBe(0);
    // 100% fee credit: the buyer's net cost is zero.
    expect(afterExpiry.amAvailable).toBe(availableBeforeOffer);

    const listingAfter = readListing(listing.id);
    expect(listingAfter.status).toBe("ACTIVE");
    expect(listingAfter.offerCount).toBe(listingAfterCreation.offerCount);
    expect(listingAfter.askAm).toBe(listingAfterCreation.askAm);

    const afterSweep = snapshotState(offer.id, listing.id);
    await expectError(
      await postAction("withdraw", offer.id, { session: buyerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterSweep);

    await expectError(
      await postAction("reject", offer.id, { session: sellerSession }),
      409,
      "CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterSweep);
    expect(balances(buyer.id).amAvailable).toBe(availableBeforeOffer);
  });
});

describe("offer action rate limit", () => {
  it.each(["withdraw", "reject"] as const)(
    "does not rate-limit repeated %s actions",
    async (action) => {
      const auth = action === "withdraw" ? { session: buyerSession } : { session: sellerSession };
      const offersToActOn = Array.from({ length: 11 }, () => {
        const target = addListing({
          askAm: 10_000,
          minOfferAm: 5_000,
          shippingAm: 0,
          initialAskAm: 10_000,
        });
        const offer = createOffer(harness.client, {
          listing: target,
          buyer,
          amount: 5_000,
          now: harness.clock.now(),
        });
        postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
        return offer;
      });

      for (const [index, offer] of offersToActOn.entries()) {
        const response = await postAction(action, offer.id, auth);
        expect(response.status, `${action} ${index + 1}`).toBe(200);
      }

      for (const offer of offersToActOn) {
        expect(readOffer(offer.id).status).toBe(action === "withdraw" ? "WITHDRAWN" : "REJECTED");
      }
    },
  );
});

describe("offer action idempotency scoping", () => {
  it("scopes the same idempotency key per endpoint", async () => {
    // Two 400 AM offers with 30 AM shipping and a 2 AM fee each need 900 AM.
    fundAm(buyer, 30_000);
    const firstListing = addListing();
    const secondListing = addListing();
    const firstOffer = await createOfferThroughApi(firstListing.id);
    const secondOffer = await createOfferThroughApi(secondListing.id);
    const key = harness.crypto.randomUuid();

    const withdraw = await postAction(
      "withdraw",
      firstOffer.id,
      { session: buyerSession },
      { key },
    );
    expect(withdraw.status).toBe(200);

    const reject = await postAction("reject", secondOffer.id, { session: sellerSession }, { key });
    expect(reject.status).toBe(200);

    expect(readOffer(firstOffer.id).status).toBe("WITHDRAWN");
    expect(readOffer(secondOffer.id).status).toBe("REJECTED");
    expect(actionTransactions(firstOffer.id)).toHaveLength(2);
    expect(actionTransactions(secondOffer.id)).toHaveLength(2);
  });

  it("rejects the same key with a different request hash as 409 IDEMPOTENCY_CONFLICT", async () => {
    const listing = addListing();
    const offer = await createOfferThroughApi(listing.id);
    const key = harness.crypto.randomUuid();

    const first = await postAction("withdraw", offer.id, { session: buyerSession }, { key });
    expect(first.status).toBe(200);
    const afterFirst = snapshotState(offer.id, listing.id);

    await expectError(
      await postAction(
        "withdraw",
        offer.id,
        { session: buyerSession },
        { key, json: { retry: true } },
      ),
      409,
      "IDEMPOTENCY_CONFLICT",
    );
    expect(snapshotState(offer.id, listing.id)).toEqual(afterFirst);
  });
});
