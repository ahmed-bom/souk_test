import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings, offers } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createSuspendedUser,
  createTestHttpApp,
  fetchCsrf,
  type ListingRow,
  type OfferRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  PLATFORM_AM_ESCROW,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-05 accept security contract (manager-defined, PLAN.md §9, §10; docs/API.md
// §1.4, §1.6, §1.7, §1.8, §7; docs/TESTING.md §5, §6.3):
// - Accept is limited to the seller of the original buyer offer. Anonymous,
//   suspended, and unknown sessions -> 401 UNAUTHENTICATED. Any other authenticated
//   actor (buyer, unrelated seller, admin) -> 403 FORBIDDEN. Unknown ids -> 404
//   NOT_FOUND. Every rejection changes no offer, listing, order, escrow, balance, or
//   ledger row.
// - Accept requires the session CSRF token: missing, wrong, another session's token,
//   or a cross-origin request -> 403 CSRF_INVALID with no side effects.
// - Accept requires a UUID Idempotency-Key: missing or malformed -> 422
//   VALIDATION_ERROR with no side effects.
// - Idempotency keys are scoped per user: the same key used by another seller on their
//   own offer is a fresh accept, never a replay of the first seller's order.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. A real pending offer is created through the M5-01
// route for every test. No domain, service, or database mock. Notifications are M7-01
// and are not asserted.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;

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

type StateSnapshot = {
  offer: OfferRow;
  listing: ListingRow;
  offersCount: number;
  ordersCount: number;
  transactions: number;
  entries: number;
  escrow: number;
  buyerBalances: Balances;
  sellerBalances: Balances;
};

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let otherBuyer: UserRow;
let otherBuyerSession: AuthSessionCookies;
let otherSeller: UserRow;
let otherSellerSession: AuthSessionCookies;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let listing: ListingRow;
let offerId: string;

beforeEach(async () => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offer-accept-authz-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-accept-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  otherBuyer = createKycUser(harness.client, {
    email: "offer-accept-authz-other-buyer@example.com",
  });
  otherBuyerSession = createAuthSession(harness, otherBuyer);
  otherSeller = createKycUser(harness.client, {
    email: "offer-accept-authz-other-seller@example.com",
  });
  otherSellerSession = createAuthSession(harness, otherSeller);
  admin = createAdmin(harness.client, { email: "offer-accept-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);

  listing = addListing(seller);
  fundAm(buyer, 60_000);
  offerId = (await createOfferThroughApi(listing.id, buyerSession)).id;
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

function addListing(owner: UserRow): ListingRow {
  return createListingRow(harness.client, {
    seller: owner,
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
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

function platformEscrowBalance(): number {
  return createLedgerService(harness.client).getBalance(PLATFORM_AM_ESCROW);
}

function snapshotState(): StateSnapshot {
  return {
    offer: readOffer(offerId),
    listing: readListing(listing.id),
    offersCount: countRows(harness.client, "offers"),
    ordersCount: countRows(harness.client, "orders"),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    escrow: platformEscrowBalance(),
    buyerBalances: getWalletBalances(harness.client, buyer.id),
    sellerBalances: getWalletBalances(harness.client, seller.id),
  };
}

async function createOfferThroughApi(
  listingId: string,
  session: AuthSessionCookies,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_am: OFFER_AMOUNT },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function postAccept(
  targetOfferId: string,
  auth: CallAuth,
  options: { key?: string | null } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, `/api/v1/offers/${targetOfferId}/accept`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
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

describe("accept authorization", () => {
  it("denies anonymous accept with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postAccept(offerId, {
        session: null,
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("denies the buyer, an unrelated seller, and an admin with 403 FORBIDDEN and no side effects", async () => {
    const cases: ReadonlyArray<readonly [string, AuthSessionCookies]> = [
      ["buyer", buyerSession],
      ["unrelated seller", otherSellerSession],
      ["admin", adminSession],
    ];

    for (const [label, session] of cases) {
      const before = snapshotState();
      const response = await postAccept(offerId, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("denies a suspended seller with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspendedSeller = createSuspendedUser(harness.client, {
      email: "offer-accept-authz-suspended-seller@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedSellerSession = createAuthSession(harness, suspendedSeller);
    const before = snapshotState();

    await expectError(
      await postAccept(offerId, { session: suspendedSellerSession }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("returns 404 NOT_FOUND for an unknown offer and no side effects", async () => {
    // Control: a known offer accepts, proving the route exists and is reachable.
    const control = await postAccept(offerId, { session: sellerSession });
    expect(control.status).toBe(201);

    const unknownId = harness.crypto.randomUuid();
    const before = snapshotState();

    await expectError(await postAccept(unknownId, { session: sellerSession }), 404, "NOT_FOUND");
    expect(snapshotState()).toEqual(before);
  });
});

describe("accept CSRF enforcement", () => {
  it("rejects missing, wrong, another session, and cross-origin CSRF with no side effects", async () => {
    // Control: the same valid token accepts a second listing's offer, proving the
    // CSRF middleware does not reject every request on this route.
    fundAm(otherBuyer, 60_000);
    const controlListing = addListing(seller);
    const controlOffer = await createOfferThroughApi(controlListing.id, otherBuyerSession);
    const control = await postAccept(controlOffer.id, { session: sellerSession });
    expect(control.status).toBe(201);

    const another = createKycUser(harness.client, {
      email: "offer-accept-authz-csrf-other@example.com",
    });
    const anotherSession = createAuthSession(harness, another);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing", { session: sellerSession, csrf: null }],
      ["wrong", { session: sellerSession, csrf: "wrong-csrf-token" }],
      ["another session", { session: sellerSession, csrf: anotherSession.csrfToken }],
      ["cross-origin", { session: sellerSession, origin: "http://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const before = snapshotState();
      const response = await postAccept(offerId, auth);
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "CSRF_INVALID");
      expect(snapshotState(), label).toEqual(before);
    }
  });
});

describe("accept idempotency key validation", () => {
  it("requires a UUID key with 422 VALIDATION_ERROR and no side effects", async () => {
    const beforeMissing = snapshotState();
    await expectError(
      await postAccept(offerId, { session: sellerSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(beforeMissing);

    const beforeMalformed = snapshotState();
    await expectError(
      await postAccept(offerId, { session: sellerSession }, { key: "not-a-uuid" }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(beforeMalformed);
  });
});

describe("accept idempotency user scoping", () => {
  it("never replays one seller's accept response against another seller's offer", async () => {
    fundAm(otherBuyer, 60_000);
    const otherListing = addListing(otherSeller);
    const otherOffer = await createOfferThroughApi(otherListing.id, otherBuyerSession);
    const key = harness.crypto.randomUuid();

    const first = await postAccept(offerId, { session: sellerSession }, { key });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { data: { order: { id: string; offer_id: string } } };
    expect(firstBody.data.order.offer_id).toBe(offerId);

    const second = await postAccept(otherOffer.id, { session: otherSellerSession }, { key });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as {
      data: { order: { id: string; offer_id: string } };
    };
    expect(secondBody.data.order.offer_id).toBe(otherOffer.id);
    expect(secondBody.data.order.id).not.toBe(firstBody.data.order.id);

    expect(readOffer(offerId).status).toBe("ACCEPTED");
    expect(readOffer(otherOffer.id).status).toBe("ACCEPTED");
    expect(readListing(listing.id).status).toBe("SOLD");
    expect(readListing(otherListing.id).status).toBe("SOLD");
    expect(countRows(harness.client, "orders")).toBe(2);
    expect(getWalletBalances(harness.client, buyer.id).amHeld).toBe(0);
    expect(getWalletBalances(harness.client, otherBuyer.id).amHeld).toBe(0);
  });
});
