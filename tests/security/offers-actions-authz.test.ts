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

// M5-03 offer withdraw/reject security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.6, §1.7, §1.8, §7; docs/TESTING.md §5, §6.3):
// - Withdraw is limited to the buyer of the original buyer offer; reject is limited to
//   the listing seller. Anonymous/suspended -> 401 UNAUTHENTICATED. Any other
//   authenticated actor (seller, unrelated buyer/seller, admin) -> 403 FORBIDDEN.
//   Unknown ids -> 404 NOT_FOUND. Every rejection changes no offer, listing, balance,
//   or ledger row.
// - Both actions require the session CSRF token: missing, wrong, another session's
//   token, or a cross-origin request -> 403 CSRF_INVALID with no side effects.
// - Both actions require a UUID Idempotency-Key: missing or malformed -> 422
//   VALIDATION_ERROR with no side effects.
// - Idempotency keys are scoped per user: the same key used by another buyer on their
//   own offer is a fresh action, never a replay of the first buyer's response.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. A real pending offer is created through the M5-01
// route for every test. No domain, service, or database mock.

const AM = 100;
const OFFER_AMOUNT = 40_000;

type OfferAction = "withdraw" | "reject";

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

type StateSnapshot = {
  offer: OfferRow;
  listing: ListingRow;
  transactions: number;
  entries: number;
  buyerBalances: ReturnType<typeof getWalletBalances>;
  sellerBalances: ReturnType<typeof getWalletBalances>;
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
  seller = createKycUser(harness.client, { email: "offer-actions-authz-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "offer-actions-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  otherBuyer = createKycUser(harness.client, {
    email: "offer-actions-authz-other-buyer@example.com",
  });
  otherBuyerSession = createAuthSession(harness, otherBuyer);
  otherSeller = createKycUser(harness.client, {
    email: "offer-actions-authz-other-seller@example.com",
  });
  otherSellerSession = createAuthSession(harness, otherSeller);
  admin = createAdmin(harness.client, { email: "offer-actions-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);

  listing = addListing();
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

function snapshotState(): StateSnapshot {
  return {
    offer: readOffer(offerId),
    listing: readListing(listing.id),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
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

async function postAction(
  action: OfferAction,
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

  return request(harness.app, `/api/v1/offers/${targetOfferId}/${action}`, {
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

describe("withdraw authorization", () => {
  it("denies anonymous withdraw with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postAction("withdraw", offerId, {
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
      const response = await postAction("withdraw", offerId, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });
});

describe("reject authorization", () => {
  it("denies anonymous reject with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postAction("reject", offerId, {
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
      const response = await postAction("reject", offerId, { session });
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "FORBIDDEN");
      expect(snapshotState(), label).toEqual(before);
    }
  });
});

describe("suspended and unknown", () => {
  it("denies suspended accounts with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspendedBuyer = createSuspendedUser(harness.client, {
      email: "offer-actions-authz-suspended-buyer@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedBuyerSession = createAuthSession(harness, suspendedBuyer);
    const suspendedSeller = createSuspendedUser(harness.client, {
      email: "offer-actions-authz-suspended-seller@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedSellerSession = createAuthSession(harness, suspendedSeller);
    const before = snapshotState();

    await expectError(
      await postAction("withdraw", offerId, { session: suspendedBuyerSession }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await postAction("reject", offerId, { session: suspendedSellerSession }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("returns 404 NOT_FOUND for unknown ids and no side effects", async () => {
    const unknownId = harness.crypto.randomUuid();
    const before = snapshotState();

    await expectError(
      await postAction("withdraw", unknownId, { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    await expectError(
      await postAction("reject", unknownId, { session: sellerSession }),
      404,
      "NOT_FOUND",
    );
    expect(snapshotState()).toEqual(before);
  });
});

describe("CSRF enforcement", () => {
  it("rejects missing, wrong, another session, and cross-origin CSRF on both actions", async () => {
    const another = createKycUser(harness.client, {
      email: "offer-actions-authz-csrf-other@example.com",
    });
    const anotherSession = createAuthSession(harness, another);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing", { session: buyerSession, csrf: null }],
      ["wrong", { session: buyerSession, csrf: "wrong-csrf-token" }],
      ["another session", { session: buyerSession, csrf: anotherSession.csrfToken }],
      ["cross-origin", { session: buyerSession, origin: "http://evil.example" }],
    ];

    for (const action of ["withdraw", "reject"] as const) {
      for (const [label, auth] of cases) {
        const before = snapshotState();
        const response = await postAction(action, offerId, auth);
        expect(response.status, `${action} ${label}`).toBe(403);
        await expectError(response, 403, "CSRF_INVALID");
        expect(snapshotState(), `${action} ${label}`).toEqual(before);
      }
    }
  });
});

describe("idempotency key validation", () => {
  it("requires a UUID key on both actions with 422 VALIDATION_ERROR and no side effects", async () => {
    for (const action of ["withdraw", "reject"] as const) {
      const auth = action === "withdraw" ? { session: buyerSession } : { session: sellerSession };

      const beforeMissing = snapshotState();
      await expectError(
        await postAction(action, offerId, auth, { key: null }),
        422,
        "VALIDATION_ERROR",
      );
      expect(snapshotState(), `${action} missing`).toEqual(beforeMissing);

      const beforeMalformed = snapshotState();
      await expectError(
        await postAction(action, offerId, auth, { key: "not-a-uuid" }),
        422,
        "VALIDATION_ERROR",
      );
      expect(snapshotState(), `${action} malformed`).toEqual(beforeMalformed);
    }
  });
});

describe("idempotency user scoping", () => {
  it("never replays one buyer's response against another buyer's offer", async () => {
    fundAm(otherBuyer, 60_000);
    const otherListing = addListing();
    const otherOffer = await createOfferThroughApi(otherListing.id, otherBuyerSession);
    const key = harness.crypto.randomUuid();

    const first = await postAction("withdraw", offerId, { session: buyerSession }, { key });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { data: { offer: { id: string } } };
    expect(firstBody.data.offer.id).toBe(offerId);

    const second = await postAction(
      "withdraw",
      otherOffer.id,
      { session: otherBuyerSession },
      { key },
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { data: { offer: { id: string } } };
    expect(secondBody.data.offer.id).toBe(otherOffer.id);

    expect(readOffer(offerId).status).toBe("WITHDRAWN");
    expect(readOffer(otherOffer.id).status).toBe("WITHDRAWN");
    expect(getWalletBalances(harness.client, buyer.id).amHeld).toBe(0);
    expect(getWalletBalances(harness.client, otherBuyer.id).amHeld).toBe(0);
  });
});
