import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings, offers } from "../../src/db/schema.js";
import type { CreateOfferOptions, OfferRow, OfferStatus } from "../helpers/factories.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createTestHttpApp,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M5-02 offer list and detail contract (manager-defined, PLAN.md §3 D-12/D-26, §5.3,
// §6.3, §8.1, §8.3, §9; docs/API.md §1.5, §1.6, §7):
// - GET /api/v1/offers is auth-only. `role` buyer/seller/admin/omitted scopes the rows:
//   buyers see rows addressed to them (buyer offers and seller counters), sellers see
//   rows on their listings and counters they created, a non-admin without `role` sees the
//   union, admins see everything, and a non-admin asking for `role=admin` is forbidden.
// - Every list item has exactly id, listing_id, listing_title (snapshot), kind,
//   amount_am, shipping_am, fee_am, hold_am (amount + shipping), lowercase status,
//   expires_at, created_at, and counter_offer_id. No snapshot, address, buyer/seller id,
//   or contact detail leaks.
// - `status` accepts only lowercase offer statuses; invalid values are 422.
// - Pagination defaults to page 1 / limit 20, caps limit at 50, echoes page/limit/total,
//   and orders rows by created_at descending.
// - GET /api/v1/offers/:id is auth-only and limited to the buyer, the seller, and admins.
//   It returns the list fields plus buyer_id, seller_id, parent_offer_id, responded_at,
//   and the immutable listing snapshot taken at offer creation. A countered buyer offer
//   links its child seller counter; the counter row is not linked back.
// - Unknown id -> 404 NOT_FOUND; an unrelated authenticated user -> 403 FORBIDDEN.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions, and
// the injected clock. No domain, service, or database mock.

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const OFFER_TTL_MS = 48 * HOUR_MS;
const COUNTER_TTL_MS = 24 * HOUR_MS;

const LIST_ITEM_KEYS = [
  "amount_am",
  "counter_offer_id",
  "created_at",
  "expires_at",
  "fee_am",
  "hold_am",
  "id",
  "kind",
  "listing_id",
  "listing_title",
  "shipping_am",
  "status",
].sort();

const DETAIL_KEYS = [
  ...LIST_ITEM_KEYS,
  "buyer_id",
  "listing",
  "parent_offer_id",
  "responded_at",
  "seller_id",
].sort();

const SNAPSHOT_KEYS = [
  "ask_am",
  "category_id",
  "city",
  "condition",
  "description",
  "expires_at",
  "initial_ask_am",
  "listing_id",
  "min_offer_am",
  "seller_id",
  "shipping_am",
  "status",
  "title",
].sort();

type OfferListItem = {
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
};

type OfferDetail = OfferListItem & {
  buyer_id: string;
  seller_id: string;
  parent_offer_id: string | null;
  responded_at: number | null;
  listing: Record<string, unknown>;
};

type OfferListBody = {
  data: OfferListItem[];
  page: number;
  limit: number;
  total: number;
};

type OfferDetailBody = { data: { offer: OfferDetail } };

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type OfferOverrides = Partial<
  Omit<CreateOfferOptions, "listing" | "buyer" | "parentOffer" | "kind">
>;

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let otherBuyer: UserRow;
let otherSeller: UserRow;
let admin: UserRow;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offer-read-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-read-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  otherBuyer = createKycUser(harness.client, { email: "offer-read-other-buyer@example.com" });
  otherSeller = createKycUser(harness.client, { email: "offer-read-other-seller@example.com" });
  admin = createAdmin(harness.client, { email: "offer-read-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
});

afterEach(() => {
  harness.cleanup();
});

function addListing(
  owner: UserRow,
  overrides: Partial<Parameters<typeof createListingRow>[1]> = {},
): ListingRow {
  return createListingRow(harness.client, {
    seller: owner,
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    ...overrides,
  });
}

function addOffer(
  listing: ListingRow,
  buyerRef: UserRow,
  overrides: OfferOverrides = {},
): OfferRow {
  return createOffer(harness.client, { listing, buyer: buyerRef, ...overrides });
}

function readOfferRow(id: string): OfferRow {
  const row = harness.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${id} to exist`);
  }
  return row;
}

function getOffers(session: AuthSessionCookies | null, query = ""): Promise<Response> {
  return request(
    harness.app,
    `/api/v1/offers${query}`,
    session === null ? {} : { cookies: session.cookies },
  );
}

function getOfferDetail(session: AuthSessionCookies | null, id: string): Promise<Response> {
  return request(
    harness.app,
    `/api/v1/offers/${id}`,
    session === null ? {} : { cookies: session.cookies },
  );
}

async function listOffers(session: AuthSessionCookies, query = ""): Promise<OfferListBody> {
  const response = await getOffers(session, query);
  expect(response.status).toBe(200);
  return (await response.json()) as OfferListBody;
}

async function readOfferDetail(session: AuthSessionCookies, id: string): Promise<OfferDetail> {
  const response = await getOfferDetail(session, id);
  expect(response.status).toBe(200);
  const body = (await response.json()) as OfferDetailBody;
  return body.data.offer;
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

function expectListItemShape(item: OfferListItem): void {
  expect(Object.keys(item).sort()).toEqual(LIST_ITEM_KEYS);
  expect(typeof item.hold_am).toBe("number");
  expect(item.hold_am).toBe(item.amount_am + item.shipping_am);
}

function expectDetailShape(detail: OfferDetail): void {
  expect(Object.keys(detail).sort()).toEqual(DETAIL_KEYS);
  expect(detail.hold_am).toBe(detail.amount_am + detail.shipping_am);
  expect(Object.keys(detail.listing).sort()).toEqual(SNAPSHOT_KEYS);
}

function ids(body: OfferListBody): string[] {
  return body.data.map((item) => item.id);
}

describe("GET /api/v1/offers role scoping", () => {
  it("returns only rows addressed to the buyer, including seller counters", async () => {
    const ownSellerListing = addListing(seller, { title: "Annonce du vendeur" });
    const foreignListing = addListing(otherSeller, { title: "Annonce d'un autre vendeur" });

    const countered = addOffer(ownSellerListing, buyer, { amount: 40_000, createdAt: 1_000 });
    const counter = createOffer(harness.client, {
      listing: ownSellerListing,
      parentOffer: countered,
      amount: 42_000,
      createdAt: 2_000,
    });
    const rival = addOffer(ownSellerListing, otherBuyer, { amount: 41_000, createdAt: 3_000 });
    const remote = addOffer(foreignListing, buyer, { amount: 40_000, createdAt: 4_000 });

    const body = await listOffers(buyerSession, "?role=buyer");

    expect(body.total).toBe(3);
    expect(ids(body)).toEqual([remote.id, counter.id, countered.id]);
    expect(body.data.map((item) => item.kind).sort()).toEqual([
      "buyer_offer",
      "buyer_offer",
      "seller_counter",
    ]);
    expect(ids(body)).not.toContain(rival.id);
    for (const item of body.data) {
      expectListItemShape(item);
    }
  });

  it("returns only rows on the seller's listings and counters the seller created", async () => {
    const ownListing = addListing(seller, { title: "Annonce à moi" });
    const foreignListing = addListing(otherSeller, { title: "Annonce d'un autre" });

    const firstOffer = addOffer(ownListing, buyer, { amount: 40_000, createdAt: 1_000 });
    const counter = createOffer(harness.client, {
      listing: ownListing,
      parentOffer: firstOffer,
      amount: 42_000,
      createdAt: 2_000,
    });
    const secondOffer = addOffer(ownListing, otherBuyer, { amount: 41_000, createdAt: 3_000 });
    const ownPurchase = addOffer(foreignListing, seller, { amount: 40_000, createdAt: 4_000 });

    const body = await listOffers(sellerSession, "?role=seller");

    expect(body.total).toBe(3);
    expect(ids(body)).toEqual([secondOffer.id, counter.id, firstOffer.id]);
    expect(ids(body)).not.toContain(ownPurchase.id);
    for (const item of body.data) {
      expectListItemShape(item);
    }
  });

  it("returns the buyer-or-seller union when a non-admin omits role", async () => {
    const ownListing = addListing(buyer, { title: "Annonce vendue par moi" });
    const foreignListing = addListing(otherSeller, { title: "Annonce achetée ailleurs" });

    const received = addOffer(ownListing, otherBuyer, { amount: 40_000, createdAt: 1_000 });
    const sent = addOffer(foreignListing, buyer, { amount: 39_000, createdAt: 2_000 });
    const unrelated = addOffer(foreignListing, otherBuyer, { amount: 38_000, createdAt: 3_000 });

    const union = await listOffers(buyerSession);
    expect(union.total).toBe(2);
    expect(ids(union)).toEqual([sent.id, received.id]);
    expect(ids(union)).not.toContain(unrelated.id);

    const asBuyer = await listOffers(buyerSession, "?role=buyer");
    expect(asBuyer.total).toBe(1);
    expect(ids(asBuyer)).toEqual([sent.id]);

    const asSeller = await listOffers(buyerSession, "?role=seller");
    expect(asSeller.total).toBe(1);
    expect(ids(asSeller)).toEqual([received.id]);
  });

  it("shows every row to an admin with role=admin and with role omitted", async () => {
    const firstListing = addListing(seller, { title: "Annonce admin une" });
    const secondListing = addListing(otherSeller, { title: "Annonce admin deux" });
    const first = addOffer(firstListing, buyer, { amount: 40_000, createdAt: 1_000 });
    const counter = createOffer(harness.client, {
      listing: firstListing,
      parentOffer: first,
      amount: 42_000,
      createdAt: 2_000,
    });
    const second = addOffer(secondListing, otherBuyer, { amount: 39_000, createdAt: 3_000 });

    const allIds = [first.id, counter.id, second.id].sort();
    const explicit = await listOffers(adminSession, "?role=admin");
    const omitted = await listOffers(adminSession);

    expect(explicit.total).toBe(countRows(harness.client, "offers"));
    expect(explicit.total).toBe(3);
    expect([...ids(explicit)].sort()).toEqual(allIds);
    expect(omitted.total).toBe(3);
    expect([...ids(omitted)].sort()).toEqual(allIds);
  });

  it.each([
    ["buyer", (): AuthSessionCookies => buyerSession],
    ["seller", (): AuthSessionCookies => sellerSession],
  ])("rejects a non-admin %s asking for role=admin with 403 FORBIDDEN", async (_label, session) => {
    addOffer(addListing(seller), buyer, { amount: 40_000 });

    await expectError(await getOffers(session(), "?role=admin"), 403, "FORBIDDEN");
  });

  it("never leaks another user's rows through role, status, or pagination filters", async () => {
    const victimListing = addListing(otherSeller, { title: "Annonce privée victime" });
    const victimOffer = addOffer(victimListing, otherBuyer, {
      amount: 37_123,
      createdAt: 1_000,
    });
    const attackerListing = addListing(otherSeller, { title: "Annonce attaquant" });
    const attackerOffer = addOffer(attackerListing, buyer, { amount: 41_000, createdAt: 2_000 });

    const queries = [
      "",
      "?role=buyer",
      "?role=seller",
      "?role=buyer&status=pending",
      "?role=buyer&status=countered",
      "?role=seller&status=pending",
      "?page=1&limit=50",
      "?role=buyer&page=2&limit=50",
    ];

    for (const query of queries) {
      const body = await listOffers(buyerSession, query);
      const serialized = JSON.stringify(body);
      expect(serialized, query).not.toContain(victimOffer.id);
      expect(serialized, query).not.toContain(victimListing.id);
      expect(serialized, query).not.toContain("Annonce privée victime");
      expect(serialized, query).not.toContain('"amount_am":37123');
      expect(ids(body), query).not.toContain(victimOffer.id);
      expect(
        body.data.map((item) => item.amount_am),
        query,
      ).not.toContain(37123);
    }

    const own = await listOffers(buyerSession, "?role=buyer");
    expect(ids(own)).toEqual([attackerOffer.id]);
  });
});

describe("GET /api/v1/offers list item contract", () => {
  it("returns the exact list fields from the immutable snapshot and hides private data", async () => {
    const createdAt = harness.clock.now() - HOUR_MS;
    const listing = addListing(seller, {
      title: "Vélo ancien titre initial",
      description: "Description privée du snapshot qui ne doit pas apparaître.",
      condition: "BON_ETAT",
      city: "Rabat",
      askAm: 50_000,
      minOfferAm: 25_000,
      shippingAm: 3_000,
      initialAskAm: 50_000,
      expiresAt: harness.clock.now() + 7 * DAY_MS,
    });
    const offer = addOffer(listing, buyer, {
      amount: 40_000,
      feeAm: 200,
      createdAt,
      expiresAt: harness.clock.now() + OFFER_TTL_MS,
    });

    // Mutating the listing after the offer must not change the snapshot fields.
    harness.client.db
      .update(listings)
      .set({
        title: "Titre modifié après l'offre",
        description: "Description modifiée après l'offre.",
        condition: "NEUF",
        city: "Casablanca",
        askAm: 45_000,
        minOfferAm: 30_000,
        shippingAm: 4_000,
        initialAskAm: 50_000,
        status: "PAUSED",
      })
      .where(eq(listings.id, listing.id))
      .run();

    const body = await listOffers(buyerSession, "?role=buyer");
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(1);

    const item = body.data[0];
    if (item === undefined) {
      throw new Error("expected one offer list row");
    }
    expectListItemShape(item);
    expect(item).toEqual({
      id: offer.id,
      listing_id: listing.id,
      listing_title: "Vélo ancien titre initial",
      kind: "buyer_offer",
      amount_am: 40_000,
      shipping_am: 3_000,
      fee_am: 200,
      hold_am: 43_000,
      status: "pending",
      expires_at: harness.clock.now() + OFFER_TTL_MS,
      created_at: createdAt,
      counter_offer_id: null,
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(buyer.id);
    expect(serialized).not.toContain(seller.id);
    expect(serialized).not.toContain(buyer.email);
    expect(serialized).not.toContain(seller.email);
    expect(serialized).not.toContain("listing_snapshot");
    expect(serialized).not.toContain("Description privée du snapshot");
    expect(serialized).not.toContain("Titre modifié après l'offre");
    expect(serialized).not.toContain("buyer_id");
    expect(serialized).not.toContain("seller_id");
    expect(serialized).not.toContain("parent_offer_id");
    expect(serialized).not.toContain("responded_at");
    expect(serialized).not.toContain("description");
    expect(serialized).not.toContain("condition");
    expect(serialized).not.toContain("city");
  });

  it("links a countered buyer offer to its child counter and leaves the counter unlinked", async () => {
    const listing = addListing(seller, { title: "Annonce avec contre-offre", shippingAm: 3_000 });
    const original = addOffer(listing, buyer, {
      amount: 40_000,
      feeAm: 200,
      createdAt: 1_000,
      expiresAt: harness.clock.now() + OFFER_TTL_MS,
    });
    const counter = createOffer(harness.client, {
      listing,
      parentOffer: original,
      amount: 42_000,
      createdAt: 2_000,
      expiresAt: harness.clock.now() + COUNTER_TTL_MS,
    });

    const body = await listOffers(buyerSession, "?role=buyer");
    expect(body.total).toBe(2);

    const originalItem = body.data.find((item) => item.id === original.id);
    const counterItem = body.data.find((item) => item.id === counter.id);
    if (originalItem === undefined || counterItem === undefined) {
      throw new Error("expected the original offer and its counter in the list");
    }

    expectListItemShape(originalItem);
    expect(originalItem).toMatchObject({
      kind: "buyer_offer",
      status: "countered",
      amount_am: 40_000,
      shipping_am: 3_000,
      fee_am: 200,
      hold_am: 43_000,
      counter_offer_id: counter.id,
    });

    expectListItemShape(counterItem);
    expect(counterItem).toMatchObject({
      kind: "seller_counter",
      status: "pending",
      amount_am: 42_000,
      shipping_am: 3_000,
      fee_am: 200,
      hold_am: 45_000,
      counter_offer_id: null,
    });
  });

  it("returns an empty envelope when the requester has no rows", async () => {
    const body = await listOffers(buyerSession, "?role=buyer");

    expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(body.data).toEqual([]);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(0);
  });
});

describe("GET /api/v1/offers status filter", () => {
  it("matches only lowercase statuses and totals the filtered set", async () => {
    const statuses = [
      "PENDING",
      "WITHDRAWN",
      "REJECTED",
      "COUNTERED",
      "ACCEPTED",
      "EXPIRED",
      "CANCELLED",
    ] as const satisfies ReadonlyArray<OfferStatus>;
    const offersByStatus = new Map<OfferStatus, OfferRow>();
    let createdAt = 1_000;
    for (const status of statuses) {
      const listing = addListing(seller, { title: `Annonce filtre ${status}` });
      offersByStatus.set(status, addOffer(listing, buyer, { status, createdAt }));
      createdAt += 1_000;
    }
    const extraPendingListing = addListing(seller, { title: "Annonce filtre PENDING deux" });
    const extraPending = addOffer(extraPendingListing, buyer, { status: "PENDING", createdAt });

    for (const status of statuses) {
      const offer = offersByStatus.get(status);
      if (offer === undefined) {
        throw new Error(`missing ${status} fixture`);
      }
      const expected = status === "PENDING" ? [offer.id, extraPending.id] : [offer.id];
      const body = await listOffers(buyerSession, `?role=buyer&status=${status.toLowerCase()}`);

      expect(body.total, status).toBe(expected.length);
      expect([...ids(body)].sort(), status).toEqual([...expected].sort());
      expect(
        body.data.every((item) => item.status === status.toLowerCase()),
        status,
      ).toBe(true);
    }
  });

  it.each(["PENDING", "Pending", "unknown", "pending%20", ""])(
    "rejects an invalid status %j with 422 VALIDATION_ERROR",
    async (status) => {
      await expectError(
        await getOffers(buyerSession, `?status=${status}`),
        422,
        "VALIDATION_ERROR",
      );
    },
  );

  it.each(["other", "ADMIN", "buyers", ""])(
    "rejects an invalid role %j with 422 VALIDATION_ERROR",
    async (role) => {
      await expectError(await getOffers(buyerSession, `?role=${role}`), 422, "VALIDATION_ERROR");
    },
  );
});

describe("GET /api/v1/offers pagination and ordering", () => {
  it("orders rows by created_at descending", async () => {
    const oldest = addOffer(addListing(seller), buyer, { amount: 40_000, createdAt: 1_000 });
    const middle = addOffer(addListing(seller), buyer, { amount: 41_000, createdAt: 2_000 });
    const newest = addOffer(addListing(seller), buyer, { amount: 42_000, createdAt: 5_000 });

    const body = await listOffers(buyerSession, "?role=buyer");

    expect(ids(body)).toEqual([newest.id, middle.id, oldest.id]);
    expect(body.data.map((item) => item.created_at)).toEqual([5_000, 2_000, 1_000]);
  });

  it("paginates with defaults, respects the maximum limit, and reports the filtered total", async () => {
    const base = 1_700_000_000_000;
    const created = Array.from({ length: 25 }, (_, index) => {
      const listing = addListing(seller, { title: `Annonce paginée ${index}` });
      return addOffer(listing, buyer, {
        amount: 30_000,
        status: "PENDING",
        createdAt: base + index * 1_000,
      });
    });
    const newestFirst = [...created].reverse().map((offer) => offer.id);

    const first = await listOffers(buyerSession, "?role=buyer");
    expect(first.page).toBe(1);
    expect(first.limit).toBe(20);
    expect(first.total).toBe(25);
    expect(ids(first)).toEqual(newestFirst.slice(0, 20));

    const second = await listOffers(buyerSession, "?role=buyer&page=2&limit=10");
    expect(second.page).toBe(2);
    expect(second.limit).toBe(10);
    expect(second.total).toBe(25);
    expect(ids(second)).toEqual(newestFirst.slice(10, 20));

    const third = await listOffers(buyerSession, "?role=buyer&page=3&limit=10");
    expect(third.page).toBe(3);
    expect(third.limit).toBe(10);
    expect(third.total).toBe(25);
    expect(ids(third)).toEqual(newestFirst.slice(20, 30));

    const maximum = await listOffers(buyerSession, "?role=buyer&limit=50");
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(25);

    const beyond = await listOffers(buyerSession, "?role=buyer&page=4&limit=10");
    expect(beyond.page).toBe(4);
    expect(beyond.limit).toBe(10);
    expect(beyond.total).toBe(25);
    expect(beyond.data).toEqual([]);

    const seen = new Set([...ids(first), ...ids(second), ...ids(third)]);
    expect(seen.size).toBe(25);
  });

  it("totals the filtered set, not every row", async () => {
    for (let index = 0; index < 3; index += 1) {
      addOffer(addListing(seller), buyer, {
        status: "PENDING",
        createdAt: 1_000 + index,
      });
    }
    for (let index = 0; index < 2; index += 1) {
      addOffer(addListing(seller), buyer, {
        status: "REJECTED",
        createdAt: 10_000 + index,
      });
    }

    const pending = await listOffers(buyerSession, "?role=buyer&status=pending&limit=50");
    expect(pending.total).toBe(3);
    expect(pending.data).toHaveLength(3);

    const rejected = await listOffers(buyerSession, "?role=buyer&status=rejected&limit=50");
    expect(rejected.total).toBe(2);
    expect(rejected.data).toHaveLength(2);
  });

  it.each([
    ["page zero", "?page=0"],
    ["negative page", "?page=-1"],
    ["fractional page", "?page=1.5"],
    ["non-numeric page", "?page=x"],
    ["limit zero", "?limit=0"],
    ["negative limit", "?limit=-1"],
    ["limit above 50", "?limit=51"],
    ["non-numeric limit", "?limit=abc"],
  ])("rejects an invalid pagination query: %s", async (_label, query) => {
    await expectError(await getOffers(buyerSession, query), 422, "VALIDATION_ERROR");
  });
});

describe("GET /api/v1/offers/:id detail", () => {
  it("returns the full detail and the immutable snapshot taken at creation", async () => {
    const createdAt = harness.clock.now() - HOUR_MS;
    const listing = addListing(seller, {
      title: "Vélo hollandais",
      description: "Cadre acier, freins neufs, révisé.",
      condition: "BON_ETAT",
      city: "Rabat",
      askAm: 50_000,
      minOfferAm: 25_000,
      shippingAm: 3_000,
      initialAskAm: 50_000,
      expiresAt: harness.clock.now() + 7 * DAY_MS,
    });
    const offer = addOffer(listing, buyer, {
      amount: 40_000,
      feeAm: 200,
      createdAt,
      expiresAt: harness.clock.now() + OFFER_TTL_MS,
    });
    const snapshot = JSON.parse(offer.listingSnapshotJson) as Record<string, unknown>;

    harness.client.db
      .update(listings)
      .set({
        title: "Titre modifié après l'offre",
        description: "Description modifiée après l'offre.",
        condition: "NEUF",
        city: "Casablanca",
        askAm: 45_000,
        minOfferAm: 30_000,
        shippingAm: 4_000,
        initialAskAm: 50_000,
        status: "PAUSED",
        expiresAt: harness.clock.now() + 30 * DAY_MS,
      })
      .where(eq(listings.id, listing.id))
      .run();

    const detail = await readOfferDetail(buyerSession, offer.id);
    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: offer.id,
      listing_id: listing.id,
      listing_title: "Vélo hollandais",
      kind: "buyer_offer",
      amount_am: 40_000,
      shipping_am: 3_000,
      fee_am: 200,
      hold_am: 43_000,
      status: "pending",
      expires_at: harness.clock.now() + OFFER_TTL_MS,
      created_at: createdAt,
      counter_offer_id: null,
      buyer_id: buyer.id,
      seller_id: seller.id,
      parent_offer_id: null,
      responded_at: null,
    });
    expect(detail.listing).toEqual(snapshot);
    expect(detail.listing).toMatchObject({
      listing_id: listing.id,
      seller_id: seller.id,
      category_id: listing.categoryId,
      title: "Vélo hollandais",
      description: "Cadre acier, freins neufs, révisé.",
      condition: "BON_ETAT",
      city: "Rabat",
      ask_am: 50_000,
      min_offer_am: 25_000,
      shipping_am: 3_000,
      initial_ask_am: 50_000,
      status: "ACTIVE",
      expires_at: listing.expiresAt,
    });

    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("Titre modifié après l'offre");
    expect(serialized).not.toContain("Description modifiée après l'offre.");
  });

  it("links both sides of a countered pair for the buyer and the seller", async () => {
    const listing = addListing(seller, { title: "Annonce contre-offre détail" });
    const original = addOffer(listing, buyer, {
      amount: 40_000,
      feeAm: 200,
      createdAt: 1_000,
      expiresAt: harness.clock.now() + OFFER_TTL_MS,
    });
    const counter = createOffer(harness.client, {
      listing,
      parentOffer: original,
      amount: 42_000,
      createdAt: 2_000,
      expiresAt: harness.clock.now() + COUNTER_TTL_MS,
    });
    const originalRow = readOfferRow(original.id);
    expect(originalRow.status).toBe("COUNTERED");
    expect(originalRow.respondedAt).not.toBeNull();

    const buyerOriginal = await readOfferDetail(buyerSession, original.id);
    expectDetailShape(buyerOriginal);
    expect(buyerOriginal).toMatchObject({
      status: "countered",
      kind: "buyer_offer",
      parent_offer_id: null,
      counter_offer_id: counter.id,
      responded_at: originalRow.respondedAt,
      buyer_id: buyer.id,
      seller_id: seller.id,
    });

    const buyerCounter = await readOfferDetail(buyerSession, counter.id);
    expectDetailShape(buyerCounter);
    expect(buyerCounter).toMatchObject({
      status: "pending",
      kind: "seller_counter",
      parent_offer_id: original.id,
      counter_offer_id: null,
      responded_at: null,
      amount_am: 42_000,
      shipping_am: 3_000,
      fee_am: 200,
      hold_am: 45_000,
      buyer_id: buyer.id,
      seller_id: seller.id,
    });

    const sellerOriginal = await readOfferDetail(sellerSession, original.id);
    expect(sellerOriginal.counter_offer_id).toBe(counter.id);
    const sellerCounter = await readOfferDetail(sellerSession, counter.id);
    expect(sellerCounter.parent_offer_id).toBe(original.id);
    expect(sellerCounter.counter_offer_id).toBeNull();
  });

  it("returns 404 NOT_FOUND for an unknown offer id", async () => {
    await expectError(await getOfferDetail(buyerSession, "offer_missing"), 404, "NOT_FOUND");
  });
});
