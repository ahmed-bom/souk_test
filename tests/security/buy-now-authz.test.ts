import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings } from "../../src/db/schema.js";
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
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  type ListingRow,
  request,
  SESSION_COOKIE,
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

// M5-06 Buy Now security contract (manager-defined, PLAN.md §9, §10; docs/API.md
// §1.4, §1.6, §1.7, §1.8, §7; docs/TESTING.md §5, §6.3):
// - The route requires authentication, a verified email, and approved KYC.
//   Anonymous and suspended sessions -> 401 UNAUTHENTICATED; unverified ->
//   403 EMAIL_NOT_VERIFIED; KYC not approved -> 403 KYC_REQUIRED.
// - The listing seller cannot buy their own listing -> 403 FORBIDDEN. Buyer and
//   unrelated seller users may buy; an approved KYC admin buys as a normal buyer,
//   and a non-KYC admin is gated by KYC_REQUIRED. No extra admin restriction is
//   invented.
// - Every rejected request changes no listing, order, offer, balance, escrow, or
//   ledger row.
// - Global CSRF applies: missing, wrong, another session's, and cross-origin
//   tokens -> 403 CSRF_INVALID. The session-bound header token and the documented
//   form fields (csrf_token + idempotency_key) are accepted.
// - The UUID Idempotency-Key is required: missing or malformed -> 422
//   VALIDATION_ERROR with no side effects.
// - Unknown listing ids -> 404 NOT_FOUND; a known active listing proves the route
//   is reachable in the same test.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger,
// real sessions/CSRF, the real sweep, and the injected clock. No domain, service,
// or database mock. Notifications are M7-01 and are not asserted.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const DAY_MS = 86_400_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type BuyNowBody = {
  data: { order: { id: string; buyer_id: string; listing_id: string; offer_id: string | null } };
};

type Balances = ReturnType<typeof getWalletBalances>;

type StateSnapshot = {
  listing: ListingRow;
  orders: number;
  offers: number;
  transactions: number;
  entries: number;
  idempotency: number;
  escrow: number;
  buyerBalances: Balances;
  sellerBalances: Balances;
};

type CallAuth = {
  session: AuthSessionCookies | null;
  cookies?: Record<string, string | undefined>;
  csrf?: string | null;
  origin?: string;
};

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let listing: ListingRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "buy-now-authz-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, { email: "buy-now-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  listing = addListing(seller);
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

function addListing(owner: UserRow): ListingRow {
  return createListingRow(harness.client, {
    seller: owner,
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
    expiresAt: harness.clock.now() + DAY_MS,
  });
}

function readListing(id: string): ListingRow {
  const row = harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${id} to exist`);
  }
  return row;
}

function platformEscrowBalance(): number {
  return createLedgerService(harness.client).getBalance(PLATFORM_AM_ESCROW);
}

function snapshotState(): StateSnapshot {
  return {
    listing: readListing(listing.id),
    orders: countRows(harness.client, "orders"),
    offers: countRows(harness.client, "offers"),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    escrow: platformEscrowBalance(),
    buyerBalances: getWalletBalances(harness.client, buyer.id),
    sellerBalances: getWalletBalances(harness.client, seller.id),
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

async function postBuyNow(
  listingId: string,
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

  return request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
  });
}

describe("buy now authentication and KYC gates", () => {
  it("denies anonymous buy now with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = snapshotState();

    await expectError(
      await postBuyNow(listing.id, {
        session: null,
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("denies a suspended session with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "buy-now-authz-suspended@example.com",
      kycStatus: "APPROVED",
    });
    const suspendedSession = createAuthSession(harness, suspended);
    const before = snapshotState();

    await expectError(
      await postBuyNow(listing.id, { session: suspendedSession }),
      401,
      "UNAUTHENTICATED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it("denies an unverified email with 403 EMAIL_NOT_VERIFIED and no side effects", async () => {
    const unverified = createUnverifiedUser(harness.client, {
      email: "buy-now-authz-unverified@example.com",
    });
    const unverifiedSession = createAuthSession(harness, unverified);
    const before = snapshotState();

    await expectError(
      await postBuyNow(listing.id, { session: unverifiedSession }),
      403,
      "EMAIL_NOT_VERIFIED",
    );
    expect(snapshotState()).toEqual(before);
  });

  it.each(["NOT_SUBMITTED", "PENDING", "REJECTED"] as const)(
    "denies a %s KYC status with 403 KYC_REQUIRED and no side effects",
    async (kycStatus) => {
      const notApproved = createUser(harness.client, {
        email: `buy-now-authz-kyc-${kycStatus.toLowerCase()}@example.com`,
        kycStatus,
      });
      const notApprovedSession = createAuthSession(harness, notApproved);
      const before = snapshotState();

      await expectError(
        await postBuyNow(listing.id, { session: notApprovedSession }),
        403,
        "KYC_REQUIRED",
      );
      expect(snapshotState()).toEqual(before);
    },
  );

  it("denies a non-KYC admin with 403 KYC_REQUIRED and no side effects", async () => {
    const admin = createAdmin(harness.client, { email: "buy-now-authz-admin-no-kyc@example.com" });
    const adminSession = createAuthSession(harness, admin);
    const before = snapshotState();

    await expectError(await postBuyNow(listing.id, { session: adminSession }), 403, "KYC_REQUIRED");
    expect(snapshotState()).toEqual(before);
  });
});

describe("buy now authorization", () => {
  it("refuses the listing seller buying their own listing with 403 FORBIDDEN and no side effects", async () => {
    fundAm(seller, 60_000);
    const before = snapshotState();

    await expectError(await postBuyNow(listing.id, { session: sellerSession }), 403, "FORBIDDEN");
    expect(snapshotState()).toEqual(before);
  });

  it("allows an unrelated seller to buy another seller's listing as a buyer", async () => {
    const unrelatedSeller = createKycUser(harness.client, {
      email: "buy-now-authz-unrelated-seller@example.com",
    });
    const unrelatedSellerSession = createAuthSession(harness, unrelatedSeller);
    fundAm(unrelatedSeller, 60_000);

    const response = await postBuyNow(listing.id, { session: unrelatedSellerSession });
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      buyer_id: unrelatedSeller.id,
      offer_id: null,
    });
    expect(readListing(listing.id).status).toBe("SOLD");
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
  });

  it("allows a KYC-approved admin to buy as a normal buyer", async () => {
    const admin = createKycUser(harness.client, {
      email: "buy-now-authz-admin-kyc@example.com",
      role: "ADMIN",
    });
    const adminSession = createAuthSession(harness, admin);
    fundAm(admin, 60_000);

    const response = await postBuyNow(listing.id, { session: adminSession });
    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      buyer_id: admin.id,
      offer_id: null,
    });
    expect(readListing(listing.id).status).toBe("SOLD");
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
  });

  it("returns 404 NOT_FOUND for an unknown listing with no side effects", async () => {
    // Control: a known active listing accepts, proving the route exists and is reachable.
    const controlListing = addListing(seller);
    const control = await postBuyNow(controlListing.id, { session: buyerSession });
    expect(control.status).toBe(201);

    const before = snapshotState();
    await expectError(
      await postBuyNow(harness.crypto.randomUuid(), { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    expect(snapshotState()).toEqual(before);
  });
});

describe("buy now CSRF enforcement", () => {
  it("rejects missing, wrong, another session, missing cookie, and cross-origin CSRF with no side effects", async () => {
    // Control: a second funded buyer buys a second listing with a valid token.
    const controlBuyer = createKycUser(harness.client, {
      email: "buy-now-authz-csrf-control@example.com",
    });
    const controlBuyerSession = createAuthSession(harness, controlBuyer);
    fundAm(controlBuyer, 60_000);
    const controlListing = addListing(seller);
    const control = await postBuyNow(controlListing.id, { session: controlBuyerSession });
    expect(control.status).toBe(201);

    const another = createKycUser(harness.client, {
      email: "buy-now-authz-csrf-other@example.com",
    });
    const anotherSession = createAuthSession(harness, another);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: buyerSession, csrf: null }],
      ["wrong token", { session: buyerSession, csrf: "wrong-csrf-token" }],
      ["another session token", { session: buyerSession, csrf: anotherSession.csrfToken }],
      [
        "missing csrf cookie",
        {
          session: buyerSession,
          cookies: { [SESSION_COOKIE]: buyerSession.sessionToken },
        },
      ],
      ["cross-origin", { session: buyerSession, origin: "http://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const before = snapshotState();
      const response = await postBuyNow(listing.id, auth);
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "CSRF_INVALID");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("accepts the documented csrf_token and idempotency_key form fields", async () => {
    const formKey = harness.crypto.randomUuid();

    const response = await request(harness.app, `/api/v1/listings/${listing.id}/buy-now`, {
      method: "POST",
      cookies: buyerSession.cookies,
      urlencoded: {
        csrf_token: buyerSession.csrfToken,
        idempotency_key: formKey,
      },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as BuyNowBody;
    expect(body.data.order).toMatchObject({
      listing_id: listing.id,
      buyer_id: buyer.id,
      offer_id: null,
    });
    expect(readListing(listing.id).status).toBe("SOLD");
    expect(countRows(harness.client, "orders")).toBe(1);
    expect(platformEscrowBalance()).toBe(ASK + SHIPPING);
    expect(countRows(harness.client, "idempotency_keys")).toBe(1);
  });
});

describe("buy now idempotency key validation", () => {
  it("requires a UUID Idempotency-Key with 422 VALIDATION_ERROR and no side effects", async () => {
    const beforeMissing = snapshotState();
    await expectError(
      await postBuyNow(listing.id, { session: buyerSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(beforeMissing);

    const beforeMalformed = snapshotState();
    await expectError(
      await postBuyNow(listing.id, { session: buyerSession }, { key: "not-a-uuid" }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(beforeMalformed);
    expect(countRows(harness.client, "idempotency_keys")).toBe(0);
  });
});
