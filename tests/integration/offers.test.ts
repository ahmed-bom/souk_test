import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerTransactions, listings, offers } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-01 offer creation contract (manager-defined, PLAN.md §3 D-12/D-17/D-26, §4.2,
// §4.4, §5.2, §5.3, §8.1, §8.2, §8.3; docs/API.md §1.4, §1.5, §1.6, §7):
// - POST /api/v1/listings/:id/offers is KYC-only JSON `{ amount_am }`, CSRF-protected,
//   and requires an Idempotency-Key. No shipping address is collected or stored.
// - Success charges exactly 2 AM as OFFER_FEE, holds amount + listing shipping as
//   OFFER_HOLD, returns the contracted totals and savings from the pre-drop ask, stores
//   a 48h PENDING BUYER_OFFER with the documented immutable listing snapshot, increments
//   offer_count, and applies the opt-in 1 AM price drop without going below the minimum.
// - Seller, unverified, non-KYC, non-ACTIVE listing, invalid amount, duplicate pending
//   offer, idempotency conflict, insufficient funds, and rate-limited requests all leave
//   zero side effects.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. No domain, service, or database mock.

const AM = 100;
const OFFER_FEE = 200;
const BUY_NOW_FEE = 100;
const HOUR_MS = 3_600_000;
const OFFER_TTL_MS = 48 * HOUR_MS;

type OfferBody = {
  data: {
    offer: {
      id: string;
      amount_am: number;
      shipping_am: number;
      fee_am: number;
      status: string;
      expires_at: number;
    };
    hold_am: number;
    total_if_accepted_am: number;
    savings_vs_ask_am: number;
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

type Balances = ReturnType<typeof getWalletBalances>;

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offers-seller@example.com" });
  buyer = createKycUser(harness.client, { email: "offers-buyer@example.com" });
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

function readOffer(id: string): typeof offers.$inferSelect {
  const row = harness.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${id} to exist`);
  }
  return row;
}

function transactionOfType(
  transactions: ReadonlyArray<typeof ledgerTransactions.$inferSelect>,
  type: "OFFER_FEE" | "OFFER_HOLD",
): typeof ledgerTransactions.$inferSelect {
  const row = transactions.find((transaction) => transaction.type === type);
  if (row === undefined) {
    throw new Error(`expected a ${type} ledger transaction`);
  }
  return row;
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

async function postOffer(
  listingId: string,
  body: unknown,
  auth: CallAuth = { session: buyerSession },
  key: string | null = harness.crypto.randomUuid(),
): Promise<Response> {
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    json: body,
  });
}

type ListingSideEffects = {
  offers: number;
  ledgerTransactions: number;
  offerCount: number;
  askAm: number;
  balances: Balances;
};

function sideEffects(listingId: string, userId = buyer.id): ListingSideEffects {
  const listing = readListing(listingId);
  return {
    offers: countRows(harness.client, "offers"),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    offerCount: listing.offerCount,
    askAm: listing.askAm,
    balances: getWalletBalances(harness.client, userId),
  };
}

describe("POST /api/v1/listings/:id/offers create", () => {
  it("creates a pending offer with the exact fee, hold, totals, savings, expiry, and snapshot", async () => {
    const listing = addListing({
      askAm: 50_000,
      minOfferAm: 25_000,
      shippingAm: 3_000,
      initialAskAm: 50_000,
      priceDropEnabled: 1,
    });
    fundAm(buyer, 60_000);
    const now = harness.clock.now();
    const balancesBefore = getWalletBalances(harness.client, buyer.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const response = await postOffer(listing.id, { amount_am: 45_000 });
    expect(response.status).toBe(201);

    const body = (await response.json()) as OfferBody;
    const data = body.data;
    expect(Object.keys(data).sort()).toEqual([
      "hold_am",
      "offer",
      "savings_vs_ask_am",
      "total_if_accepted_am",
    ]);
    expect(Object.keys(data.offer).sort()).toEqual([
      "amount_am",
      "expires_at",
      "fee_am",
      "id",
      "shipping_am",
      "status",
    ]);
    expect(data.offer.id).toMatch(UUID_RE);
    expect(data.offer).toEqual({
      id: data.offer.id,
      amount_am: 45_000,
      shipping_am: 3_000,
      fee_am: OFFER_FEE,
      status: "pending",
      expires_at: now + OFFER_TTL_MS,
    });
    expect(data.hold_am).toBe(48_000);
    expect(data.total_if_accepted_am).toBe(48_200);
    // (pre-drop ask 50,000 + shipping 3,000 + Buy Now fee 100) - total 48,200
    expect(data.savings_vs_ask_am).toBe(50_000 + 3_000 + BUY_NOW_FEE - 48_200);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("default_address");

    expect(readOffer(data.offer.id)).toMatchObject({
      id: data.offer.id,
      listingId: listing.id,
      buyerId: buyer.id,
      sellerId: seller.id,
      amountAm: 45_000,
      shippingAm: 3_000,
      feeAm: OFFER_FEE,
      kind: "BUYER_OFFER",
      parentOfferId: null,
      status: "PENDING",
      expiresAt: now + OFFER_TTL_MS,
      respondedAt: null,
    });

    const snapshot = JSON.parse(readOffer(data.offer.id).listingSnapshotJson) as unknown;
    expect(snapshot).toEqual({
      listing_id: listing.id,
      seller_id: seller.id,
      category_id: listing.categoryId,
      title: listing.title,
      description: listing.description,
      condition: listing.condition,
      city: listing.city,
      ask_am: 50_000,
      min_offer_am: 25_000,
      shipping_am: 3_000,
      initial_ask_am: 50_000,
      status: "ACTIVE",
      expires_at: listing.expiresAt,
    });

    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 2);
    const transactions = harness.client.db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.referenceId, data.offer.id))
      .all()
      .sort((left, right) => left.type.localeCompare(right.type));
    expect(transactions.map((transaction) => transaction.type)).toEqual([
      "OFFER_FEE",
      "OFFER_HOLD",
    ]);
    for (const transaction of transactions) {
      expect(transaction.referenceType).toBe("OFFER");
      expect(transaction.referenceId).toBe(data.offer.id);
    }

    const feeLines = ledgerLinesForTransaction(
      harness.client,
      transactionOfType(transactions, "OFFER_FEE").id,
    );
    expect(feeLines).toHaveLength(2);
    expect(feeLines).toContainEqual({
      id: expect.any(String),
      ownerType: "USER",
      ownerId: buyer.id,
      accountKind: "USER_AM_AVAILABLE",
      currency: "AM",
      amount: -OFFER_FEE,
    });
    expect(feeLines).toContainEqual({
      id: expect.any(String),
      ownerType: "PLATFORM",
      ownerId: "PLATFORM",
      accountKind: "PLATFORM_AM_REVENUE",
      currency: "AM",
      amount: OFFER_FEE,
    });
    expect(feeLines.reduce((total, line) => total + line.amount, 0)).toBe(0);

    const holdLines = ledgerLinesForTransaction(
      harness.client,
      transactionOfType(transactions, "OFFER_HOLD").id,
    );
    expect(holdLines).toHaveLength(2);
    expect(holdLines).toContainEqual({
      id: expect.any(String),
      ownerType: "USER",
      ownerId: buyer.id,
      accountKind: "USER_AM_AVAILABLE",
      currency: "AM",
      amount: -48_000,
    });
    expect(holdLines).toContainEqual({
      id: expect.any(String),
      ownerType: "USER",
      ownerId: buyer.id,
      accountKind: "USER_AM_HELD",
      currency: "AM",
      amount: 48_000,
    });
    expect(holdLines.reduce((total, line) => total + line.amount, 0)).toBe(0);

    expect(getWalletBalances(harness.client, buyer.id)).toEqual({
      mad: balancesBefore.mad,
      amAvailable: balancesBefore.amAvailable - 48_200,
      amHeld: balancesBefore.amHeld + 48_000,
    });

    const updated = readListing(listing.id);
    expect(updated.offerCount).toBe(1);
    expect(updated.askAm).toBe(49_900);
    expect(updated.initialAskAm).toBe(50_000);
  });

  it("leaves the ask unchanged when the price drop is disabled", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 60_000);

    const response = await postOffer(listing.id, { amount_am: 40_000 });
    expect(response.status).toBe(201);
    const body = (await response.json()) as OfferBody;
    expect(body.data.savings_vs_ask_am).toBe(9_900);

    const updated = readListing(listing.id);
    expect(updated.offerCount).toBe(1);
    expect(updated.askAm).toBe(50_000);
    expect(updated.initialAskAm).toBe(50_000);
  });

  it("never drops the ask below the minimum offer", async () => {
    const listing = addListing({
      askAm: 50_000,
      minOfferAm: 49_900,
      initialAskAm: 50_000,
      priceDropEnabled: 1,
    });
    fundAm(buyer, 60_000);

    const response = await postOffer(listing.id, { amount_am: 49_900 });
    expect(response.status).toBe(201);

    const updated = readListing(listing.id);
    expect(updated.offerCount).toBe(1);
    expect(updated.askAm).toBe(49_900);
    expect(updated.initialAskAm).toBe(50_000);
  });

  it("accepts an offer when the available balance is exactly hold plus fee", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    // 400 AM offer + 30 AM shipping + 2 AM fee = 432 AM.
    fundAm(buyer, 43_200);
    expect(getWalletBalances(harness.client, buyer.id)).toMatchObject({
      amAvailable: 43_200,
      amHeld: 0,
    });

    const response = await postOffer(listing.id, { amount_am: 40_000 });
    expect(response.status).toBe(201);

    expect(getWalletBalances(harness.client, buyer.id)).toMatchObject({
      amAvailable: 0,
      amHeld: 43_000,
    });
  });

  it("rejects one minor unit short with 409 INSUFFICIENT_FUNDS and rolls back fully", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 43_199);
    const before = sideEffects(listing.id);

    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }),
      409,
      "INSUFFICIENT_FUNDS",
    );

    expect(sideEffects(listing.id)).toEqual(before);
  });
});

describe("offer creation listing state guards", () => {
  it.each(["PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects a %s listing with 409 CONFLICT and no side effects",
    async (status) => {
      const listing = addListing({ status });
      fundAm(buyer, 60_000);
      const before = sideEffects(listing.id);

      await expectError(await postOffer(listing.id, { amount_am: 40_000 }), 409, "CONFLICT");

      expect(sideEffects(listing.id)).toEqual(before);
      expect(readListing(listing.id).status).toBe(status);
    },
  );

  it("returns 404 NOT_FOUND for an unknown listing with no side effects", async () => {
    fundAm(buyer, 60_000);
    const before = {
      offers: countRows(harness.client, "offers"),
      ledgerTransactions: countRows(harness.client, "ledger_transactions"),
      balances: getWalletBalances(harness.client, buyer.id),
    };

    await expectError(await postOffer("listing_missing", { amount_am: 40_000 }), 404, "NOT_FOUND");

    expect({
      offers: countRows(harness.client, "offers"),
      ledgerTransactions: countRows(harness.client, "ledger_transactions"),
      balances: getWalletBalances(harness.client, buyer.id),
    }).toEqual(before);

    // Prove the route exists: the same authenticated request on a real listing works.
    const known = addListing({ priceDropEnabled: 0 });
    expect((await postOffer(known.id, { amount_am: 40_000 })).status).toBe(201);
  });
});

describe("offer amount validation", () => {
  const invalidBodies: ReadonlyArray<readonly [string, unknown]> = [
    ["below the minimum", { amount_am: 24_900 }],
    ["equal to the ask", { amount_am: 50_000 }],
    ["above the ask", { amount_am: 50_100 }],
    ["zero", { amount_am: 0 }],
    ["negative", { amount_am: -100 }],
    ["non-integer", { amount_am: 40_000.5 }],
    ["missing", {}],
  ];

  it.each(invalidBodies)(
    "rejects an amount %s with 422 and no side effects",
    async (_label, body) => {
      const listing = addListing({ priceDropEnabled: 0 });
      fundAm(buyer, 60_000);
      const before = sideEffects(listing.id);

      await expectError(await postOffer(listing.id, body), 422, "VALIDATION_ERROR");

      expect(sideEffects(listing.id)).toEqual(before);
    },
  );

  it("rejects a listing whose minimum offer equals the ask with 422", async () => {
    const listing = addListing({
      askAm: 50_000,
      minOfferAm: 50_000,
      initialAskAm: 50_000,
      priceDropEnabled: 0,
    });
    fundAm(buyer, 60_000);
    const before = sideEffects(listing.id);

    await expectError(await postOffer(listing.id, { amount_am: 50_000 }), 422, "VALIDATION_ERROR");

    expect(sideEffects(listing.id)).toEqual(before);
  });
});

describe("duplicate pending offers", () => {
  it("rejects a second pending offer from the same buyer with 409 DUPLICATE_OFFER and no extra fee or hold", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 90_000);

    const first = await postOffer(listing.id, { amount_am: 40_000 });
    expect(first.status).toBe(201);
    const before = sideEffects(listing.id);

    await expectError(await postOffer(listing.id, { amount_am: 40_000 }), 409, "DUPLICATE_OFFER");

    expect(sideEffects(listing.id)).toEqual(before);
  });

  it.each(["WITHDRAWN", "EXPIRED", "CANCELLED"] as const)(
    "allows a new offer after the previous offer is %s",
    async (status) => {
      const listing = addListing({ priceDropEnabled: 0 });
      fundAm(buyer, 90_000);

      const first = await postOffer(listing.id, { amount_am: 40_000 });
      expect(first.status).toBe(201);
      const firstBody = (await first.json()) as OfferBody;
      harness.client.db
        .update(offers)
        .set({ status, respondedAt: harness.clock.now() })
        .where(eq(offers.id, firstBody.data.offer.id))
        .run();

      const second = await postOffer(listing.id, { amount_am: 40_000 });
      expect(second.status).toBe(201);
      const secondBody = (await second.json()) as OfferBody;
      expect(secondBody.data.offer.id).not.toBe(firstBody.data.offer.id);
      expect(countRows(harness.client, "offers")).toBe(2);
      expect(readListing(listing.id).offerCount).toBe(2);
    },
  );

  it("allows a different buyer to offer on the same listing", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 60_000);
    const otherBuyer = createKycUser(harness.client, {
      email: "offers-other-buyer@example.com",
    });
    const otherSession = createAuthSession(harness, otherBuyer);
    fundAm(otherBuyer, 60_000);

    const first = await postOffer(listing.id, { amount_am: 40_000 });
    expect(first.status).toBe(201);

    const second = await postOffer(listing.id, { amount_am: 41_000 }, { session: otherSession });
    expect(second.status).toBe(201);

    expect(countRows(harness.client, "offers")).toBe(2);
    expect(readListing(listing.id).offerCount).toBe(2);
  });
});

describe("offer creation idempotency", () => {
  it("rejects a missing or malformed Idempotency-Key with 422 and no side effects", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 60_000);

    const missingBefore = sideEffects(listing.id);
    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, undefined, null),
      422,
      "VALIDATION_ERROR",
    );
    expect(sideEffects(listing.id)).toEqual(missingBefore);

    const malformedBefore = sideEffects(listing.id);
    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, undefined, "not-a-uuid"),
      422,
      "VALIDATION_ERROR",
    );
    expect(sideEffects(listing.id)).toEqual(malformedBefore);
  });

  it("replays the stored 201 for the same key and payload without a second charge or hold", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 60_000);
    const key = harness.crypto.randomUuid();

    const first = await postOffer(listing.id, { amount_am: 40_000 }, undefined, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as OfferBody;
    const afterFirst = sideEffects(listing.id);

    const second = await postOffer(listing.id, { amount_am: 40_000 }, undefined, key);
    expect(second.status).toBe(201);
    expect((await second.json()) as OfferBody).toEqual(firstBody);
    expect(sideEffects(listing.id)).toEqual(afterFirst);
    expect(countRows(harness.client, "offers")).toBe(1);
  });

  it("rejects the same key with a different payload as 409 IDEMPOTENCY_CONFLICT", async () => {
    const listing = addListing({ priceDropEnabled: 0 });
    fundAm(buyer, 60_000);
    const key = harness.crypto.randomUuid();

    const first = await postOffer(listing.id, { amount_am: 40_000 }, undefined, key);
    expect(first.status).toBe(201);
    const afterFirst = sideEffects(listing.id);

    await expectError(
      await postOffer(listing.id, { amount_am: 41_000 }, undefined, key),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    expect(sideEffects(listing.id)).toEqual(afterFirst);
  });
});
