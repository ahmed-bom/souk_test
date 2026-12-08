import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings, offers } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer as createOfferRow,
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
import { getWalletBalances, postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M5-04 counter security contract (manager-defined, PLAN.md §9, §10; docs/API.md
// §1.4, §1.6, §1.7, §1.8, §7; docs/TESTING.md §5, §6.3):
// - Counter is limited to the listing seller; counter-accept and counter-reject are
//   limited to the buyer of the seller counter. Anonymous/suspended -> 401
//   UNAUTHENTICATED. Any other authenticated actor (buyer, unrelated seller, unrelated
//   buyer, admin) -> 403 FORBIDDEN. Unknown ids -> 404 NOT_FOUND. Every rejection
//   changes no offer, listing, balance, order, or ledger row.
// - All three actions require the session CSRF token: missing, wrong, another session's
//   token, or a cross-origin request -> 403 CSRF_INVALID with no side effects.
// - All three actions require a UUID Idempotency-Key: missing or malformed -> 422
//   VALIDATION_ERROR with no side effects.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. The pending buyer offer and its real hold are
// created through the real M5-01 route. The pending seller counter precondition was
// created directly because counter generation is not the subject of these authz tests.
// No domain, service, or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const COUNTER_AMOUNT = 45_000;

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
  counter: OfferRow;
  listing: ListingRow;
  offers: number;
  orders: number;
  transactions: number;
  entries: number;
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
let offer: OfferRow;
let counter: OfferRow;

beforeEach(async () => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offer-counters-authz-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-counters-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  otherBuyer = createKycUser(harness.client, {
    email: "offer-counters-authz-other-buyer@example.com",
  });
  otherBuyerSession = createAuthSession(harness, otherBuyer);
  otherSeller = createKycUser(harness.client, {
    email: "offer-counters-authz-other-seller@example.com",
  });
  otherSellerSession = createAuthSession(harness, otherSeller);
  admin = createAdmin(harness.client, { email: "offer-counters-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);

  fundAm(buyer, 60_000);
  listing = addListing();
  offer = await createOfferThroughApi(listing.id, buyerSession);
  counter = createOfferRow(harness.client, {
    listing,
    parentOffer: offer,
    amount: COUNTER_AMOUNT,
    feeAm: 0,
    now: harness.clock.now(),
  });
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

function readOffer(id: string): OfferRow {
  const row = harness.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${id} to exist`);
  }
  return row;
}

function readListing(id: string): ListingRow {
  const row = harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${id} to exist`);
  }
  return row;
}

function balances(userId: string): Balances {
  return getWalletBalances(harness.client, userId);
}

function snapshotState(): StateSnapshot {
  return {
    offer: readOffer(offer.id),
    counter: readOffer(counter.id),
    listing: readListing(listing.id),
    offers: countRows(harness.client, "offers"),
    orders: countRows(harness.client, "orders"),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    buyerBalances: balances(buyer.id),
    sellerBalances: balances(seller.id),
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

async function postCounter(
  offerId: string,
  body: unknown,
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

  return request(harness.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    json: body,
  });
}

async function postCounterAccept(
  counterId: string,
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

  return request(harness.app, `/api/v1/offers/${counterId}/counter-accept`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
  });
}

async function postCounterReject(
  counterId: string,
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

  return request(harness.app, `/api/v1/offers/${counterId}/counter-reject`, {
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

describe("counter authorization", () => {
  it("denies anonymous requests with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postCounter(
        offer.id,
        { amount_am: COUNTER_AMOUNT },
        {
          session: null,
          cookies: { [CSRF_COOKIE]: csrf.token },
          csrf: csrf.token,
        },
      ),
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
      const response = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("denies a suspended seller with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspendedSeller = createSuspendedUser(harness.client, {
      email: "offer-counters-authz-suspended-seller@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedSellerSession = createAuthSession(harness, suspendedSeller);
    const before = snapshotState();

    await expectError(
      await postCounter(
        offer.id,
        { amount_am: COUNTER_AMOUNT },
        { session: suspendedSellerSession },
      ),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("returns 404 NOT_FOUND for an unknown offer with no side effects", async () => {
    const before = snapshotState();

    await expectError(
      await postCounter(
        harness.crypto.randomUuid(),
        { amount_am: COUNTER_AMOUNT },
        { session: sellerSession },
      ),
      404,
      "NOT_FOUND",
    );
    expect(snapshotState()).toEqual(before);
  });
});

describe("counter-accept authorization", () => {
  it("denies anonymous requests with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postCounterAccept(counter.id, {
        session: null,
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("denies the seller, an unrelated buyer, and an admin with 403 FORBIDDEN and no side effects", async () => {
    const cases: ReadonlyArray<readonly [string, AuthSessionCookies]> = [
      ["seller", sellerSession],
      ["unrelated buyer", otherBuyerSession],
      ["admin", adminSession],
    ];

    for (const [label, session] of cases) {
      const before = snapshotState();
      const response = await postCounterAccept(counter.id, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("denies a suspended buyer with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspendedBuyer = createSuspendedUser(harness.client, {
      email: "offer-counters-authz-suspended-buyer@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedBuyerSession = createAuthSession(harness, suspendedBuyer);
    const before = snapshotState();

    await expectError(
      await postCounterAccept(counter.id, { session: suspendedBuyerSession }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("returns 404 NOT_FOUND for an unknown counter with no side effects", async () => {
    const before = snapshotState();

    await expectError(
      await postCounterAccept(harness.crypto.randomUuid(), { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    expect(snapshotState()).toEqual(before);
  });
});

describe("counter-reject authorization", () => {
  it("denies anonymous requests with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postCounterReject(counter.id, {
        session: null,
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("denies the seller, an unrelated buyer, and an admin with 403 FORBIDDEN and no side effects", async () => {
    const cases: ReadonlyArray<readonly [string, AuthSessionCookies]> = [
      ["seller", sellerSession],
      ["unrelated buyer", otherBuyerSession],
      ["admin", adminSession],
    ];

    for (const [label, session] of cases) {
      const before = snapshotState();
      const response = await postCounterReject(counter.id, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("denies a suspended buyer with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspendedBuyer = createSuspendedUser(harness.client, {
      email: "offer-counters-authz-suspended-reject-buyer@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedBuyerSession = createAuthSession(harness, suspendedBuyer);
    const before = snapshotState();

    await expectError(
      await postCounterReject(counter.id, { session: suspendedBuyerSession }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("returns 404 NOT_FOUND for an unknown counter with no side effects", async () => {
    const before = snapshotState();

    await expectError(
      await postCounterReject(harness.crypto.randomUuid(), { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    expect(snapshotState()).toEqual(before);
  });
});

describe("counter CSRF enforcement", () => {
  it("rejects missing, wrong, another session, and cross-origin CSRF on all three actions", async () => {
    const another = createKycUser(harness.client, {
      email: "offer-counters-authz-csrf-other@example.com",
    });
    const anotherSession = createAuthSession(harness, another);

    const counterCases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing", { session: sellerSession, csrf: null }],
      ["wrong", { session: sellerSession, csrf: "wrong-csrf-token" }],
      ["another session", { session: sellerSession, csrf: anotherSession.csrfToken }],
      ["cross-origin", { session: sellerSession, origin: "http://evil.example" }],
    ];
    for (const [label, auth] of counterCases) {
      const before = snapshotState();
      const response = await postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, auth);
      expect(response.status, `counter ${label}`).toBe(403);
      await expectError(response, 403, "CSRF_INVALID");
      expect(snapshotState(), `counter ${label}`).toEqual(before);
    }

    const buyerCases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing", { session: buyerSession, csrf: null }],
      ["wrong", { session: buyerSession, csrf: "wrong-csrf-token" }],
      ["another session", { session: buyerSession, csrf: anotherSession.csrfToken }],
      ["cross-origin", { session: buyerSession, origin: "http://evil.example" }],
    ];
    for (const action of ["counter-accept", "counter-reject"] as const) {
      for (const [label, auth] of buyerCases) {
        const before = snapshotState();
        const response =
          action === "counter-accept"
            ? await postCounterAccept(counter.id, auth)
            : await postCounterReject(counter.id, auth);
        expect(response.status, `${action} ${label}`).toBe(403);
        await expectError(response, 403, "CSRF_INVALID");
        expect(snapshotState(), `${action} ${label}`).toEqual(before);
      }
    }
  });
});

describe("counter idempotency key validation", () => {
  it("requires a UUID key on all three actions with 422 VALIDATION_ERROR and no side effects", async () => {
    const cases: ReadonlyArray<readonly [string, (key: string | null) => Promise<Response>]> = [
      [
        "counter",
        (key) =>
          postCounter(offer.id, { amount_am: COUNTER_AMOUNT }, { session: sellerSession }, { key }),
      ],
      [
        "counter-accept",
        (key) => postCounterAccept(counter.id, { session: buyerSession }, { key }),
      ],
      [
        "counter-reject",
        (key) => postCounterReject(counter.id, { session: buyerSession }, { key }),
      ],
    ];

    for (const [action, call] of cases) {
      const beforeMissing = snapshotState();
      await expectError(await call(null), 422, "VALIDATION_ERROR");
      expect(snapshotState(), `${action} missing`).toEqual(beforeMissing);

      const beforeMalformed = snapshotState();
      await expectError(await call("not-a-uuid"), 422, "VALIDATION_ERROR");
      expect(snapshotState(), `${action} malformed`).toEqual(beforeMalformed);
    }
  });
});
