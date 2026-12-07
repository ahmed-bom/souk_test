import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DbClient } from "../../src/db/client.js";
import { ledgerEntries, ledgerTransactions, listings, offers, users } from "../../src/db/schema.js";
import { createListingSweepTasks, runSweep } from "../../src/services/sweep.service.js";
import {
  type CreateListingOptions,
  countRows,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  postBuyAmSetup,
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M4-07 listing expiry and grace contract (manager-defined, PLAN.md §5.2, §5.7,
// §6.2, §6.3, §8.3; docs/TESTING.md §7.3):
// - createListingSweepTasks(client) returns two sweep tasks in order: listing
//   expiry/clamping first, offer expiry second.
// - ACTIVE and PAUSED listings with expires_at <= now become EXPIRED with
//   updated_at = now. SOLD, REMOVED, and already EXPIRED listings are untouched.
// - Pending buyer offers on a just-expired listing are clamped to
//   min(offer.expires_at, listing.expires_at + 24h). Pending seller counters keep
//   their own expiry.
// - A PENDING buyer offer with expires_at <= now becomes EXPIRED, releases its full
//   amount + shipping hold as OFFER_HOLD_RELEASE, and credits exactly 2 AM from
//   platform revenue as FEE_CREDIT.
// - A PENDING seller counter with expires_at <= now becomes EXPIRED, releases the
//   full parent hold the same way, credits exactly 1 AM, and leaves the parent
//   COUNTERED.
// - One ledger transaction per offer per movement, reference type OFFER and
//   reference id = the expiring row id. Non-PENDING offers are untouched. A second
//   sweep posts nothing and changes no balance.
//
// Tests use the real temporary SQLite database, the real sweep service, the real
// ledger, the injected clock, and the factory-built offer rows. Every hold is posted
// through the real ledger. No domain, service, or database mock.

const AM = 100;
const REAL_NOW = Date.UTC(2026, 1, 10, 12, 0, 0, 0);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

type LedgerLine = ReturnType<typeof ledgerLinesForTransaction>[number];

let harness: TestHttpApp;
let seller: UserRow;
let sequence = 0;

beforeEach(() => {
  harness = createTestHttpApp({ realNow: REAL_NOW });
  seller = createKycUser(harness.client, { email: "expiry-seller@example.com" });
});

afterEach(() => {
  harness.cleanup();
});

function addListing(overrides: Partial<Omit<CreateListingOptions, "seller">> = {}): ListingRow {
  return createListingRow(harness.client, { seller, ...overrides });
}

function addBuyer(availableAm = 99_900): UserRow {
  sequence += 1;
  const buyer = createKycUser(harness.client, {
    email: `expiry-buyer-${sequence}@example.com`,
  });
  postWelcomeBonus(harness.client, buyer.id, 100_000);
  postBuyAmSetup(harness.client, buyer.id, availableAm + AM);
  return buyer;
}

function addBuyerOffer(listing: ListingRow, buyer: UserRow, expiresAt: number): OfferRow {
  const offer = createOffer(harness.client, {
    listing,
    buyer,
    expiresAt,
    now: REAL_NOW,
  });
  postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
  return offer;
}

function addSellerCounter(listing: ListingRow, parent: OfferRow, expiresAt: number): OfferRow {
  return createOffer(harness.client, {
    listing,
    parentOffer: parent,
    expiresAt,
    now: REAL_NOW,
  });
}

function readListing(client: DbClient, listingId: string): ListingRow {
  const row = client.db.select().from(listings).where(eq(listings.id, listingId)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${listingId} to exist`);
  }
  return row;
}

function readOffer(client: DbClient, offerId: string): OfferRow {
  const row = client.db.select().from(offers).where(eq(offers.id, offerId)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${offerId} to exist`);
  }
  return row;
}

function balances(userId: string) {
  return getWalletBalances(harness.client, userId);
}

function advanceTo(epochMs: number): void {
  harness.clock.setOffsetMs(epochMs - REAL_NOW);
}

function sweep(): void {
  runSweep(harness.client, harness.clock, createListingSweepTasks(harness.client));
}

function offerLedgerTransactions(offerId: string) {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, offerId))
    .all();
}

function requireOfferTransaction(
  offerId: string,
  type: "OFFER_HOLD_RELEASE" | "FEE_CREDIT",
): typeof ledgerTransactions.$inferSelect {
  const row = harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(and(eq(ledgerTransactions.referenceId, offerId), eq(ledgerTransactions.type, type)))
    .get();
  if (row === undefined) {
    throw new Error(`expected a ${type} transaction referencing offer ${offerId}`);
  }
  return row;
}

function expectLine(lines: readonly LedgerLine[], expected: Partial<LedgerLine>): void {
  expect(lines).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
}

function expectBalanced(lines: readonly LedgerLine[]): void {
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

/**
 * Pin the exact expiry movements: one OFFER_HOLD_RELEASE for the full hold and one
 * FEE_CREDIT for the documented percentage, both referenced by the expiring row id.
 */
function expectExpiryLedger(
  offerId: string,
  holdAm: number,
  creditAm: number,
  buyerId: string,
): void {
  const transactions = offerLedgerTransactions(offerId);
  expect(transactions).toHaveLength(2);
  for (const transaction of transactions) {
    expect(transaction.referenceType).toBe("OFFER");
  }

  const release = requireOfferTransaction(offerId, "OFFER_HOLD_RELEASE");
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

  const credit = requireOfferTransaction(offerId, "FEE_CREDIT");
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

describe("createListingSweepTasks", () => {
  it("returns the listing task and the offer task", () => {
    expect(createListingSweepTasks(harness.client)).toHaveLength(2);
  });
});

describe("listing expiry", () => {
  it("expires ACTIVE and PAUSED listings at the exact boundary and leaves other statuses untouched", () => {
    const boundary = harness.clock.now();
    const active = addListing({ status: "ACTIVE", expiresAt: boundary });
    const paused = addListing({ status: "PAUSED", expiresAt: boundary });
    const sold = addListing({ status: "SOLD", expiresAt: boundary - DAY_MS });
    const removed = addListing({ status: "REMOVED", expiresAt: boundary - DAY_MS });
    const alreadyExpired = addListing({ status: "EXPIRED", expiresAt: boundary - DAY_MS });
    const future = addListing({ status: "ACTIVE", expiresAt: boundary + 1 });

    const soldBefore = readListing(harness.client, sold.id);
    const removedBefore = readListing(harness.client, removed.id);
    const expiredBefore = readListing(harness.client, alreadyExpired.id);
    const futureBefore = readListing(harness.client, future.id);

    sweep();

    const activeAfter = readListing(harness.client, active.id);
    expect(activeAfter.status).toBe("EXPIRED");
    expect(activeAfter.updatedAt).toBe(boundary);

    const pausedAfter = readListing(harness.client, paused.id);
    expect(pausedAfter.status).toBe("EXPIRED");
    expect(pausedAfter.updatedAt).toBe(boundary);

    expect(readListing(harness.client, sold.id)).toEqual(soldBefore);
    expect(readListing(harness.client, removed.id)).toEqual(removedBefore);
    expect(readListing(harness.client, alreadyExpired.id)).toEqual(expiredBefore);

    const futureAfter = readListing(harness.client, future.id);
    expect(futureAfter.status).toBe("ACTIVE");
    expect(futureAfter.updatedAt).toBe(futureBefore.updatedAt);
  });

  it("clamps pending buyer offers to the 24h grace when the listing expires", () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const lateBuyer = addBuyer();
    const late = addBuyerOffer(listing, lateBuyer, listingExpiry + 48 * HOUR_MS);
    const soonBuyer = addBuyer();
    const soon = addBuyerOffer(listing, soonBuyer, listingExpiry + 2 * HOUR_MS);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    advanceTo(listingExpiry);
    sweep();

    expect(readListing(harness.client, listing.id).status).toBe("EXPIRED");

    const lateAfter = readOffer(harness.client, late.id);
    expect(lateAfter.status).toBe("PENDING");
    expect(lateAfter.expiresAt).toBe(listingExpiry + DAY_MS);

    const soonAfter = readOffer(harness.client, soon.id);
    expect(soonAfter.status).toBe("PENDING");
    expect(soonAfter.expiresAt).toBe(listingExpiry + 2 * HOUR_MS);

    expect(balances(lateBuyer.id).amHeld).toBe(late.amountAm + late.shippingAm);
    expect(balances(soonBuyer.id).amHeld).toBe(soon.amountAm + soon.shippingAm);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });
});

describe("offer expiry", () => {
  it("expires a pending buyer offer at its own deadline with its full hold and 2 AM credit", () => {
    const listing = addListing({ expiresAt: REAL_NOW + 7 * DAY_MS });
    const buyer = addBuyer();
    const offerExpiry = REAL_NOW + 48 * HOUR_MS;
    const offer = addBuyerOffer(listing, buyer, offerExpiry);
    const holdAm = offer.amountAm + offer.shippingAm;
    const before = balances(buyer.id);
    expect(before.amHeld).toBe(holdAm);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    advanceTo(offerExpiry);
    sweep();

    expect(readListing(harness.client, listing.id).status).toBe("ACTIVE");
    expect(readOffer(harness.client, offer.id).status).toBe("EXPIRED");

    const after = balances(buyer.id);
    expect(after.amHeld).toBe(before.amHeld - holdAm);
    expect(after.amAvailable).toBe(before.amAvailable + holdAm + 2 * AM);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 2);
    expectExpiryLedger(offer.id, holdAm, 2 * AM, buyer.id);
  });

  it("expires an offer clamped into the grace only at the grace deadline", () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const graceDeadline = listingExpiry + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const buyer = addBuyer();
    const offer = addBuyerOffer(listing, buyer, listingExpiry + 100 * HOUR_MS);
    const holdAm = offer.amountAm + offer.shippingAm;
    const before = balances(buyer.id);

    advanceTo(listingExpiry);
    sweep();

    const clamped = readOffer(harness.client, offer.id);
    expect(readListing(harness.client, listing.id).status).toBe("EXPIRED");
    expect(clamped.status).toBe("PENDING");
    expect(clamped.expiresAt).toBe(graceDeadline);
    expect(balances(buyer.id)).toEqual(before);
    const ledgerAfterListingExpiry = countRows(harness.client, "ledger_transactions");

    advanceTo(graceDeadline - 1);
    sweep();

    expect(readOffer(harness.client, offer.id).status).toBe("PENDING");
    expect(balances(buyer.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterListingExpiry);

    advanceTo(graceDeadline);
    sweep();

    expect(readOffer(harness.client, offer.id).status).toBe("EXPIRED");
    const after = balances(buyer.id);
    expect(after.amHeld).toBe(before.amHeld - holdAm);
    expect(after.amAvailable).toBe(before.amAvailable + holdAm + 2 * AM);
    expectExpiryLedger(offer.id, holdAm, 2 * AM, buyer.id);
  });

  it("keeps a pending seller counter past listing expiry and expires it on its own window", () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const counterExpiry = REAL_NOW + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const buyer = addBuyer();
    const parent = addBuyerOffer(listing, buyer, REAL_NOW + 48 * HOUR_MS);
    const parentHoldAm = parent.amountAm + parent.shippingAm;
    const counter = addSellerCounter(listing, parent, counterExpiry);

    advanceTo(listingExpiry);
    sweep();

    expect(readListing(harness.client, listing.id).status).toBe("EXPIRED");
    expect(readOffer(harness.client, parent.id).status).toBe("COUNTERED");
    const counterAfterListingExpiry = readOffer(harness.client, counter.id);
    expect(counterAfterListingExpiry.status).toBe("PENDING");
    expect(counterAfterListingExpiry.expiresAt).toBe(counterExpiry);
    expect(readOffer(harness.client, parent.id).expiresAt).toBe(REAL_NOW + 48 * HOUR_MS);

    const before = balances(buyer.id);
    expect(before.amHeld).toBe(parentHoldAm);
    const ledgerAfterListingExpiry = countRows(harness.client, "ledger_transactions");

    advanceTo(counterExpiry - 1);
    sweep();

    expect(readOffer(harness.client, counter.id).status).toBe("PENDING");
    expect(balances(buyer.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterListingExpiry);

    advanceTo(counterExpiry);
    sweep();

    expect(readOffer(harness.client, counter.id).status).toBe("EXPIRED");
    expect(readOffer(harness.client, parent.id).status).toBe("COUNTERED");
    const after = balances(buyer.id);
    expect(after.amHeld).toBe(before.amHeld - parentHoldAm);
    expect(after.amAvailable).toBe(before.amAvailable + parentHoldAm + AM);
    expectExpiryLedger(counter.id, parentHoldAm, AM, buyer.id);
  });

  it("leaves non-pending offer rows and non-expiring listings untouched", () => {
    const future = addListing({ status: "ACTIVE", expiresAt: REAL_NOW + DAY_MS });
    const paused = addListing({ status: "PAUSED", expiresAt: REAL_NOW + DAY_MS });
    const buyer = addBuyer();
    const terminalStatuses = [
      "COUNTERED",
      "ACCEPTED",
      "REJECTED",
      "WITHDRAWN",
      "CANCELLED",
      "EXPIRED",
    ] as const;
    const rows = terminalStatuses.map((status) =>
      createOffer(harness.client, {
        listing: future,
        buyer,
        status,
        expiresAt: REAL_NOW - HOUR_MS,
        now: REAL_NOW,
      }),
    );
    const before = new Map(rows.map((row) => [row.id, readOffer(harness.client, row.id)]));
    const futureBefore = readListing(harness.client, future.id);
    const pausedBefore = readListing(harness.client, paused.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    sweep();

    expect(readListing(harness.client, future.id)).toEqual(futureBefore);
    expect(readListing(harness.client, future.id).status).toBe("ACTIVE");
    expect(readListing(harness.client, paused.id)).toEqual(pausedBefore);
    expect(readListing(harness.client, paused.id).status).toBe("PAUSED");

    for (const row of rows) {
      expect(readOffer(harness.client, row.id)).toEqual(before.get(row.id));
      expect(offerLedgerTransactions(row.id)).toHaveLength(0);
    }

    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });
});

describe("sweep idempotency and invariants", () => {
  it("does not post anything on a second sweep after the grace deadline", () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const graceDeadline = listingExpiry + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const buyer = addBuyer();
    const offer = addBuyerOffer(listing, buyer, listingExpiry + 100 * HOUR_MS);

    advanceTo(graceDeadline);
    sweep();

    expect(readListing(harness.client, listing.id).status).toBe("EXPIRED");
    expect(readOffer(harness.client, offer.id).status).toBe("EXPIRED");

    const transactionsAfterFirstSweep = countRows(harness.client, "ledger_transactions");
    const entriesAfterFirstSweep = countRows(harness.client, "ledger_entries");
    const balancesAfterFirstSweep = balances(buyer.id);
    const offerAfterFirstSweep = readOffer(harness.client, offer.id);
    const listingAfterFirstSweep = readListing(harness.client, listing.id);

    sweep();

    expect(countRows(harness.client, "ledger_transactions")).toBe(transactionsAfterFirstSweep);
    expect(countRows(harness.client, "ledger_entries")).toBe(entriesAfterFirstSweep);
    expect(balances(buyer.id)).toEqual(balancesAfterFirstSweep);
    expect(readOffer(harness.client, offer.id)).toEqual(offerAfterFirstSweep);
    expect(readListing(harness.client, listing.id)).toEqual(listingAfterFirstSweep);
  });

  it("runs the lazy sweep before handling a normal request and stays idempotent", async () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const graceDeadline = listingExpiry + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const buyer = addBuyer();
    const offer = addBuyerOffer(listing, buyer, listingExpiry + 100 * HOUR_MS);
    const holdAm = offer.amountAm + offer.shippingAm;
    const before = balances(buyer.id);

    advanceTo(graceDeadline);

    const response = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { id: string; status: string } };
    expect(body.data).toMatchObject({ id: listing.id, status: "EXPIRED" });

    expect(readListing(harness.client, listing.id).status).toBe("EXPIRED");
    expect(readOffer(harness.client, offer.id).status).toBe("EXPIRED");
    const after = balances(buyer.id);
    expect(after.amHeld).toBe(before.amHeld - holdAm);
    expect(after.amAvailable).toBe(before.amAvailable + holdAm + 2 * AM);
    expectExpiryLedger(offer.id, holdAm, 2 * AM, buyer.id);

    const transactionsAfterFirstRequest = countRows(harness.client, "ledger_transactions");
    const entriesAfterFirstRequest = countRows(harness.client, "ledger_entries");
    const balancesAfterFirstRequest = balances(buyer.id);
    const offerAfterFirstRequest = readOffer(harness.client, offer.id);
    const listingAfterFirstRequest = readListing(harness.client, listing.id);

    const secondResponse = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(secondResponse.status).toBe(200);
    expect(countRows(harness.client, "ledger_transactions")).toBe(transactionsAfterFirstRequest);
    expect(countRows(harness.client, "ledger_entries")).toBe(entriesAfterFirstRequest);
    expect(balances(buyer.id)).toEqual(balancesAfterFirstRequest);
    expect(readOffer(harness.client, offer.id)).toEqual(offerAfterFirstRequest);
    expect(readListing(harness.client, listing.id)).toEqual(listingAfterFirstRequest);
  });

  it("keeps every transaction balanced and every user balance non-negative", () => {
    const listingExpiry = REAL_NOW + HOUR_MS;
    const graceDeadline = listingExpiry + DAY_MS;
    const listing = addListing({ expiresAt: listingExpiry });
    const offerBuyer = addBuyer();
    addBuyerOffer(listing, offerBuyer, listingExpiry + 100 * HOUR_MS);
    const counterBuyer = addBuyer();
    const parent = addBuyerOffer(listing, counterBuyer, REAL_NOW + 48 * HOUR_MS);
    const counterExpiry = REAL_NOW + 2 * DAY_MS;
    addSellerCounter(listing, parent, counterExpiry);

    advanceTo(graceDeadline);
    sweep();
    advanceTo(counterExpiry);
    sweep();

    const sums = harness.client.db
      .select({
        transactionId: ledgerEntries.transactionId,
        total: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`,
      })
      .from(ledgerEntries)
      .groupBy(ledgerEntries.transactionId)
      .all();

    expect(sums.length).toBeGreaterThan(0);
    for (const row of sums) {
      expect(row.total).toBe(0);
    }

    const userRows = harness.client.db.select({ id: users.id }).from(users).all();
    for (const user of userRows) {
      const wallet = getWalletBalances(harness.client, user.id);
      expect(wallet.mad).toBeGreaterThanOrEqual(0);
      expect(wallet.amAvailable).toBeGreaterThanOrEqual(0);
      expect(wallet.amHeld).toBeGreaterThanOrEqual(0);
    }
  });
});
