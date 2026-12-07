import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DbClient } from "../../src/db/client.js";
import { withTransaction } from "../../src/db/client.js";
import { listings, offers } from "../../src/db/schema.js";
import { AppError } from "../../src/domain/errors.js";
import { createListingService, type ListingService } from "../../src/services/listing.service.js";
import {
  type CreateListingOptions,
  countRows,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createTestHttpApp,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M4-06 price-drop contract (manager-defined, PLAN.md §5.2, §8.3, docs/API.md §6,
// docs/TESTING.md §7.3):
// - createListingService(...).applyPaidOffer(listingId) loads the listing, requires
//   status ACTIVE (else 409 CONFLICT), applies applyPaidOfferPriceDrop, persists
//   ask_am / offer_count / updated_at using the injected clock, posts no ledger, and
//   returns { ask_am, offer_count }. Unknown listing -> 404 NOT_FOUND.
// - The public listing list and detail expose the new current ask, offer count, and
//   price-drop count.
// - The domain rule drops exactly one AM per paid offer, never below the public
//   minimum, capped at 50% of the initial ask rounded up to a whole AM. A disabled
//   rule increments the count without touching the ask.
// - Withdrawn offers still count as paid: the count is never recomputed or
//   decremented by the service.
//
// Tests use the real temporary SQLite database, the real listing service, the real
// Hono app, and the injected clock. No domain, service, or database mock.

const AM = 100;
const REAL_NOW = Date.UTC(2026, 1, 10, 12, 0, 0, 0);

type ListingSummaryBody = {
  data: Array<{
    id: string;
    ask_am: number;
    offer_count: number;
    price_drop_count: number;
  }>;
  page: number;
  limit: number;
  total: number;
};

type ListingDetailBody = {
  data: {
    id: string;
    ask_am: number;
    offer_count: number;
    price_drop_count: number;
  };
};

let harness: TestHttpApp;
let service: ListingService;
let seller: UserRow;

beforeEach(() => {
  harness = createTestHttpApp({ realNow: REAL_NOW });
  seller = createKycUser(harness.client, { email: "price-drop-seller@example.com" });
  service = createListingService({
    client: harness.client,
    clock: harness.clock,
    config: harness.config,
    crypto: harness.crypto,
  });
});

afterEach(() => {
  harness.cleanup();
});

function addListing(overrides: Partial<Omit<CreateListingOptions, "seller">> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    askAm: 50_000,
    minOfferAm: 25_000,
    initialAskAm: 50_000,
    priceDropEnabled: 1,
    ...overrides,
  });
}

function addBuyer(sequence: number): UserRow {
  return createKycUser(harness.client, {
    email: `price-drop-buyer-${sequence}@example.com`,
  });
}

function readListing(client: DbClient, listingId: string): ListingRow {
  const row = client.db.select().from(listings).where(eq(listings.id, listingId)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${listingId} to exist`);
  }
  return row;
}

function readOffer(client: DbClient, offerId: string): typeof offers.$inferSelect {
  const row = client.db.select().from(offers).where(eq(offers.id, offerId)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${offerId} to exist`);
  }
  return row;
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the callback to throw");
}

function expectAppError(run: () => unknown, code: AppError["code"]): void {
  const thrown = captureError(run);
  expect(thrown).toBeInstanceOf(AppError);
  expect((thrown as AppError).code).toBe(code);
}

describe("applyPaidOffer", () => {
  it("starts with zero paid offers, an unchanged ask, and no ledger movement", () => {
    const listing = addListing();
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const detail = service.getPublic(listing.id);

    expect(detail.ask_am).toBe(50_000);
    expect(detail.offer_count).toBe(0);
    expect(detail.price_drop_count).toBe(0);
    expect(readListing(harness.client, listing.id).askAm).toBe(50_000);
    expect(readListing(harness.client, listing.id).offerCount).toBe(0);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("drops the ask by exactly one AM for the first paid offer and posts no ledger", () => {
    const listing = addListing();
    const before = readListing(harness.client, listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const now = harness.clock.now();

    const result = service.applyPaidOffer(listing.id);

    expect(result).toEqual({ ask_am: 49_900, offer_count: 1 });

    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(49_900);
    expect(after.offerCount).toBe(1);
    expect(after.initialAskAm).toBe(before.initialAskAm);
    expect(after.updatedAt).toBe(now);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("drops one AM per paid offer across many offers and keeps the count exact", () => {
    const listing = addListing({ askAm: 40_000, minOfferAm: 20_000, initialAskAm: 40_000 });

    for (let paidOffers = 1; paidOffers <= 30; paidOffers += 1) {
      const result = service.applyPaidOffer(listing.id);
      expect(result).toEqual({
        ask_am: 40_000 - paidOffers * AM,
        offer_count: paidOffers,
      });
    }

    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(37_000);
    expect(after.offerCount).toBe(30);
    expect(after.updatedAt).toBe(harness.clock.now());
  });

  it("increments the count without moving the ask when the rule is disabled", () => {
    const listing = addListing({ priceDropEnabled: 0 });

    for (let paidOffers = 1; paidOffers <= 3; paidOffers += 1) {
      expect(service.applyPaidOffer(listing.id)).toEqual({
        ask_am: 50_000,
        offer_count: paidOffers,
      });
    }

    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(50_000);
    expect(after.offerCount).toBe(3);
  });

  it("stops exactly at the public minimum offer", () => {
    const listing = addListing({ askAm: 25_100, minOfferAm: 25_000, initialAskAm: 50_000 });

    expect(service.applyPaidOffer(listing.id)).toEqual({ ask_am: 25_000, offer_count: 1 });
    expect(service.applyPaidOffer(listing.id)).toEqual({ ask_am: 25_000, offer_count: 2 });
    expect(service.applyPaidOffer(listing.id)).toEqual({ ask_am: 25_000, offer_count: 3 });

    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(25_000);
    expect(after.minOfferAm).toBe(25_000);
    expect(after.offerCount).toBe(3);
  });

  it("never falls below 50% of the initial ask when the minimum is below that cap", () => {
    // Direct fixture: the domain rejects this minimum for a new listing, but the
    // price-drop cap must still hold on an existing row (PLAN §8.3 invariant 12).
    const listing = addListing({ askAm: 50_000, minOfferAm: 10_000, initialAskAm: 50_000 });
    const cap = 25_000;

    let lowestAsk = Number.POSITIVE_INFINITY;
    for (let paidOffers = 1; paidOffers <= 260; paidOffers += 1) {
      const result = service.applyPaidOffer(listing.id);
      expect(result.offer_count).toBe(paidOffers);
      expect(result.ask_am).toBeGreaterThanOrEqual(cap);
      lowestAsk = Math.min(lowestAsk, result.ask_am);
    }

    expect(lowestAsk).toBe(cap);
    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(cap);
    expect(after.offerCount).toBe(260);
  });

  it("keeps withdrawn offers counted as paid and never recomputes the count", () => {
    const listing = addListing({ offerCount: 2 });
    const firstBuyer = addBuyer(1);
    const secondBuyer = addBuyer(2);
    const withdrawn = createOffer(harness.client, {
      listing,
      buyer: firstBuyer,
      status: "WITHDRAWN",
    });
    const pending = createOffer(harness.client, {
      listing,
      buyer: secondBuyer,
      status: "PENDING",
    });
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const result = service.applyPaidOffer(listing.id);

    expect(result).toEqual({ ask_am: 49_900, offer_count: 3 });
    expect(readOffer(harness.client, withdrawn.id).status).toBe("WITHDRAWN");
    expect(readOffer(harness.client, pending.id).status).toBe("PENDING");
    expect(readListing(harness.client, listing.id).offerCount).toBe(3);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("exposes the new ask, offer count, and price-drop count on the public API", async () => {
    const listing = addListing();

    service.applyPaidOffer(listing.id);

    const listResponse = await request(harness.app, "/api/v1/listings");
    expect(listResponse.status).toBe(200);
    const listBody = (await listResponse.json()) as ListingSummaryBody;
    const summary = listBody.data.find((item) => item.id === listing.id);
    expect(summary).toMatchObject({
      ask_am: 49_900,
      offer_count: 1,
      price_drop_count: 1,
    });

    const detailResponse = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(detailResponse.status).toBe(200);
    const detailBody = (await detailResponse.json()) as ListingDetailBody;
    expect(detailBody.data).toMatchObject({
      ask_am: 49_900,
      offer_count: 1,
      price_drop_count: 1,
    });
  });

  it("is safe to call inside an outer transaction and rolls back with it", () => {
    const listing = addListing();
    const before = readListing(harness.client, listing.id);

    expect(() =>
      withTransaction(harness.client, () => {
        service.applyPaidOffer(listing.id);
        throw new Error("force rollback");
      }),
    ).toThrow("force rollback");

    const after = readListing(harness.client, listing.id);
    expect(after.askAm).toBe(before.askAm);
    expect(after.offerCount).toBe(before.offerCount);
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it("rejects an unknown listing with 404", () => {
    expectAppError(() => service.applyPaidOffer("listing-does-not-exist"), "NOT_FOUND");
  });

  it.each(["PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects a %s listing with 409 and leaves it unchanged",
    (status) => {
      const listing = addListing({ status });
      const before = readListing(harness.client, listing.id);

      expectAppError(() => service.applyPaidOffer(listing.id), "CONFLICT");

      expect(readListing(harness.client, listing.id)).toEqual(before);
    },
  );
});
