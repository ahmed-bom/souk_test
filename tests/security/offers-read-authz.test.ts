import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createSuspendedUser,
  createTestHttpApp,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M5-02 offer list and detail security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.8, §7; docs/TESTING.md §5, §6.3):
// - Both read endpoints are auth-only. Anonymous -> 401 UNAUTHENTICATED. A suspended
//   account has its session revoked, so the next request is also 401.
// - Detail is limited to the buyer, the seller, and admins. Any other authenticated
//   user -> 403 FORBIDDEN, and the error never contains amounts, titles, or row data.
//   An unknown id -> 404 NOT_FOUND.
// - Both parties of a countered pair may read both the original buyer offer and the
//   seller counter. Outsiders may read neither.
// - The list cannot be widened through role, status, page, or limit: a normal user
//   never sees another user's rows, and a non-admin asking for role=admin -> 403.
// - Admin sees every row through role=admin or an omitted role.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions, and
// the injected clock. No domain, service, or database mock.

const HOUR_MS = 3_600_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type OfferListBody = {
  data: Array<{
    id: string;
    listing_id: string;
    listing_title: string;
    amount_am: number;
    hold_am: number;
    counter_offer_id: string | null;
  }>;
  page: number;
  limit: number;
  total: number;
};

type OfferDetail = {
  id: string;
  listing_id: string;
  listing_title: string;
  amount_am: number;
  hold_am: number;
  buyer_id: string;
  seller_id: string;
  parent_offer_id: string | null;
  counter_offer_id: string | null;
};

type OfferDetailBody = { data: { offer: OfferDetail } };

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let outsiderBuyer: UserRow;
let outsiderBuyerSession: AuthSessionCookies;
let outsiderSeller: UserRow;
let outsiderSellerSession: AuthSessionCookies;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let suspendedSession: AuthSessionCookies;
let listing: ListingRow;
let offerId: string;
let counterId: string;
let offerAmount: number;
let offerTitle: string;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offer-read-authz-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-read-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  outsiderBuyer = createKycUser(harness.client, {
    email: "offer-read-authz-outsider-buyer@example.com",
  });
  outsiderBuyerSession = createAuthSession(harness, outsiderBuyer);
  outsiderSeller = createKycUser(harness.client, {
    email: "offer-read-authz-outsider-seller@example.com",
  });
  outsiderSellerSession = createAuthSession(harness, outsiderSeller);
  admin = createAdmin(harness.client, { email: "offer-read-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);

  const suspended = createSuspendedUser(harness.client, {
    email: "offer-read-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  offerTitle = "Annonce privée sécurité";
  offerAmount = 37_123;
  listing = createListingRow(harness.client, {
    seller,
    title: offerTitle,
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
  });
  const offer = createOffer(harness.client, {
    listing,
    buyer,
    amount: offerAmount,
    createdAt: 1_000,
  });
  offerId = offer.id;
  const counter = createOffer(harness.client, {
    listing,
    parentOffer: offer,
    amount: 42_000,
    createdAt: 2_000,
  });
  counterId = counter.id;
});

afterEach(() => {
  harness.cleanup();
});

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

function expectNoOfferLeak(body: unknown): void {
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(offerId);
  expect(serialized).not.toContain(counterId);
  expect(serialized).not.toContain(listing.id);
  expect(serialized).not.toContain(offerTitle);
  expect(serialized).not.toContain("amount_am");
  expect(serialized).not.toContain("listing_title");
}

async function readList(session: AuthSessionCookies, query = ""): Promise<OfferListBody> {
  const response = await getOffers(session, query);
  expect(response.status).toBe(200);
  return (await response.json()) as OfferListBody;
}

async function readDetail(session: AuthSessionCookies, id: string): Promise<OfferDetail> {
  const response = await getOfferDetail(session, id);
  expect(response.status).toBe(200);
  const body = (await response.json()) as OfferDetailBody;
  return body.data.offer;
}

describe("offer read authentication", () => {
  it("denies anonymous list and detail with 401 UNAUTHENTICATED and no offer data", async () => {
    const listError = await expectError(await getOffers(null), 401, "UNAUTHENTICATED");
    expectNoOfferLeak(listError);

    for (const id of [offerId, counterId]) {
      const detailError = await expectError(await getOfferDetail(null, id), 401, "UNAUTHENTICATED");
      expectNoOfferLeak(detailError);
    }
  });

  it("denies a suspended account after its session is revoked", async () => {
    await expectError(await getOffers(suspendedSession), 401, "UNAUTHENTICATED");
    await expectError(await getOfferDetail(suspendedSession, offerId), 401, "UNAUTHENTICATED");
  });
});

describe("offer detail authorization", () => {
  it("lets the buyer, seller, and admin read the offer", async () => {
    for (const session of [buyerSession, sellerSession, adminSession]) {
      const detail = await readDetail(session, offerId);
      expect(detail.id).toBe(offerId);
      expect(detail.amount_am).toBe(offerAmount);
      expect(detail.buyer_id).toBe(buyer.id);
      expect(detail.seller_id).toBe(seller.id);
    }
  });

  it("denies an unrelated buyer and an unrelated seller with 403 FORBIDDEN", async () => {
    for (const session of [outsiderBuyerSession, outsiderSellerSession]) {
      const error = await expectError(await getOfferDetail(session, offerId), 403, "FORBIDDEN");
      expectNoOfferLeak(error);
    }
  });

  it("allows both parties of a countered pair to read both rows but no outsider", async () => {
    for (const session of [buyerSession, sellerSession, adminSession]) {
      const original = await readDetail(session, offerId);
      expect(original.id).toBe(offerId);
      expect(original.parent_offer_id).toBeNull();
      expect(original.counter_offer_id).toBe(counterId);

      const counter = await readDetail(session, counterId);
      expect(counter.id).toBe(counterId);
      expect(counter.parent_offer_id).toBe(offerId);
      expect(counter.counter_offer_id).toBeNull();
      expect(counter.buyer_id).toBe(buyer.id);
      expect(counter.seller_id).toBe(seller.id);
    }

    for (const session of [outsiderBuyerSession, outsiderSellerSession]) {
      for (const id of [offerId, counterId]) {
        const error = await expectError(await getOfferDetail(session, id), 403, "FORBIDDEN");
        expectNoOfferLeak(error);
      }
    }
  });

  it("returns 404 NOT_FOUND for an unknown id to every authenticated role", async () => {
    for (const session of [
      buyerSession,
      sellerSession,
      outsiderBuyerSession,
      outsiderSellerSession,
      adminSession,
    ]) {
      await expectError(await getOfferDetail(session, "offer_missing"), 404, "NOT_FOUND");
    }
  });
});

describe("offer list authorization", () => {
  it("rejects a non-admin asking for role=admin with 403 FORBIDDEN", async () => {
    const sessions = [buyerSession, sellerSession, outsiderBuyerSession, outsiderSellerSession];

    for (const session of sessions) {
      const error = await expectError(await getOffers(session, "?role=admin"), 403, "FORBIDDEN");
      expectNoOfferLeak(error);
    }
  });

  it("never exposes another user's rows through any role, status, or page filter", async () => {
    const ownListing = createListingRow(harness.client, {
      seller: outsiderSeller,
      title: "Annonce de l'attaquant",
      askAm: 50_000,
      minOfferAm: 25_000,
      shippingAm: 3_000,
      initialAskAm: 50_000,
      priceDropEnabled: 0,
    });
    const ownOffer = createOffer(harness.client, {
      listing: ownListing,
      buyer: outsiderBuyer,
      amount: 41_000,
      createdAt: harness.clock.now() - HOUR_MS,
    });

    const queries = [
      "",
      "?role=buyer",
      "?role=seller",
      "?role=buyer&status=pending",
      "?role=seller&status=pending",
      "?role=buyer&status=countered",
      "?role=buyer&page=1&limit=50",
      "?role=buyer&page=2&limit=50",
      "?role=seller&page=1&limit=1",
    ];

    for (const query of queries) {
      const body = await readList(outsiderBuyerSession, query);
      const serialized = JSON.stringify(body);
      expect(serialized, query).not.toContain(offerId);
      expect(serialized, query).not.toContain(counterId);
      expect(serialized, query).not.toContain(offerTitle);
      expect(serialized, query).not.toContain(`"amount_am":${offerAmount}`);
      expect(
        body.data.map((item) => item.id),
        query,
      ).not.toContain(offerId);
      expect(
        body.data.map((item) => item.amount_am),
        query,
      ).not.toContain(offerAmount);
    }

    const own = await readList(outsiderBuyerSession, "?role=buyer");
    expect(own.total).toBe(1);
    expect(own.data.map((item) => item.id)).toEqual([ownOffer.id]);

    const ownAsSeller = await readList(outsiderBuyerSession, "?role=seller");
    expect(ownAsSeller.total).toBe(0);
    expect(ownAsSeller.data).toEqual([]);
  });

  it("lets an admin read every row through role=admin and an omitted role", async () => {
    const explicit = await readList(adminSession, "?role=admin");
    const omitted = await readList(adminSession);
    const totalRows = countRows(harness.client, "offers");

    expect(explicit.total).toBe(totalRows);
    expect(omitted.total).toBe(totalRows);
    expect(explicit.data.map((item) => item.id).sort()).toEqual(
      omitted.data.map((item) => item.id).sort(),
    );
    expect(explicit.data.map((item) => item.id)).toContain(offerId);
    expect(explicit.data.map((item) => item.id)).toContain(counterId);
  });
});
