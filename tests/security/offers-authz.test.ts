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
  createUser,
  fetchCsrf,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { getWalletBalances, postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M5-01 offer creation security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.6, §1.7, §1.8, §7; docs/TESTING.md §5, §6.2, §6.3):
// - POST /api/v1/listings/:id/offers is a KYC endpoint. Anonymous/suspended -> 401,
//   unverified e-mail -> 403 EMAIL_NOT_VERIFIED, KYC not APPROVED -> 403 KYC_REQUIRED,
//   seller offering on their own listing -> 403 FORBIDDEN. Rejections leave no rows,
//   ledger movement, hold, or listing mutation.
// - Every request needs the session CSRF token. Missing, wrong, another session's
//   token, or a cross-origin request -> 403 CSRF_INVALID with no side effects.
// - Offer creation is rate-limited to 10 per minute per user. The 11th request in the
//   window -> 429 RATE_LIMITED with Retry-After; another buyer is not limited.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. No domain, service, or database mock.

const AM = 100;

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

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let listing: ListingRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, { email: "offers-authz-seller@example.com" });
  buyer = createKycUser(harness.client, { email: "offers-authz-buyer@example.com" });
  buyerSession = createAuthSession(harness, buyer);
  listing = createListingRow(harness.client, {
    seller,
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
  });
});

afterEach(() => {
  harness.cleanup();
});

function fundAm(user: UserRow, availableAm: number): void {
  if (availableAm === 0) {
    return;
  }
  postWelcomeBonus(harness.client, user.id, 100_000);
  postBuyAmSetup(harness.client, user.id, availableAm + AM);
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

type SideEffects = {
  offers: number;
  ledgerTransactions: number;
  offerCount: number;
  askAm: number;
};

function sideEffects(listingId = listing.id): SideEffects {
  const row = harness.client.db.select().from(listings).where(eq(listings.id, listingId)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${listingId} to exist`);
  }
  return {
    offers: countRows(harness.client, "offers"),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    offerCount: row.offerCount,
    askAm: row.askAm,
  };
}

describe("offer creation authorization matrix", () => {
  it("denies anonymous requests with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const before = sideEffects();

    await expectError(
      await postOffer(
        listing.id,
        { amount_am: 40_000 },
        {
          session: null,
          cookies: { [CSRF_COOKIE]: csrf.token },
          csrf: csrf.token,
        },
      ),
      401,
      "UNAUTHENTICATED",
    );

    expect(sideEffects()).toEqual(before);
  });

  it("denies a suspended account with 401 UNAUTHENTICATED and no side effects", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "offers-authz-suspended@example.com",
      kycStatus: "APPROVED",
    });
    const session = createAuthSession(harness, suspended);
    const before = sideEffects();

    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, { session }),
      401,
      "UNAUTHENTICATED",
    );

    expect(sideEffects()).toEqual(before);
  });

  it("denies an unverified buyer with 403 EMAIL_NOT_VERIFIED and no side effects", async () => {
    const unverified = createKycUser(harness.client, {
      email: "offers-authz-unverified@example.com",
      emailVerifiedAt: null,
    });
    fundAm(unverified, 60_000);
    const session = createAuthSession(harness, unverified);
    const before = sideEffects();

    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, { session }),
      403,
      "EMAIL_NOT_VERIFIED",
    );

    expect(sideEffects()).toEqual(before);
  });

  it.each(["NOT_SUBMITTED", "PENDING", "REJECTED"] as const)(
    "denies a verified buyer with KYC %s with 403 KYC_REQUIRED and no side effects",
    async (kycStatus) => {
      const notApproved = createUser(harness.client, {
        email: `offers-authz-kyc-${kycStatus.toLowerCase()}@example.com`,
        emailVerifiedAt: harness.clock.now(),
        kycStatus,
      });
      fundAm(notApproved, 60_000);
      const session = createAuthSession(harness, notApproved);
      const before = sideEffects();

      await expectError(
        await postOffer(listing.id, { amount_am: 40_000 }, { session }),
        403,
        "KYC_REQUIRED",
      );

      expect(sideEffects()).toEqual(before);
    },
  );

  it("denies the seller offering on their own listing with 403 FORBIDDEN and no side effects", async () => {
    fundAm(seller, 60_000);
    const sellerSession = createAuthSession(harness, seller);
    const before = sideEffects();

    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, { session: sellerSession }),
      403,
      "FORBIDDEN",
    );

    expect(sideEffects()).toEqual(before);
  });

  it("gates a non-KYC admin with KYC_REQUIRED and lets a KYC-approved admin offer as a buyer", async () => {
    const nonKycAdmin = createAdmin(harness.client, {
      email: "offers-authz-admin-no-kyc@example.com",
    });
    fundAm(nonKycAdmin, 60_000);
    const nonKycAdminSession = createAuthSession(harness, nonKycAdmin);
    const before = sideEffects();

    await expectError(
      await postOffer(listing.id, { amount_am: 40_000 }, { session: nonKycAdminSession }),
      403,
      "KYC_REQUIRED",
    );
    expect(sideEffects()).toEqual(before);

    const kycAdmin = createKycUser(harness.client, {
      email: "offers-authz-admin-kyc@example.com",
      role: "ADMIN",
    });
    fundAm(kycAdmin, 60_000);
    const kycAdminSession = createAuthSession(harness, kycAdmin);

    const response = await postOffer(
      listing.id,
      { amount_am: 40_000 },
      { session: kycAdminSession },
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { data: { offer: { id: string } } };
    const stored = harness.client.db
      .select()
      .from(offers)
      .where(eq(offers.id, body.data.offer.id))
      .get();
    expect(stored?.buyerId).toBe(kycAdmin.id);
    expect(stored?.sellerId).toBe(seller.id);
    expect(sideEffects().offers).toBe(before.offers + 1);
  });
});

describe("offer creation CSRF enforcement", () => {
  it("rejects missing, wrong, another session, and cross-origin CSRF and changes nothing", async () => {
    fundAm(buyer, 60_000);
    const other = createKycUser(harness.client, {
      email: "offers-authz-csrf-other@example.com",
    });
    const otherSession = createAuthSession(harness, other);
    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing", { session: buyerSession, csrf: null }],
      ["wrong", { session: buyerSession, csrf: "wrong-csrf-token" }],
      ["another session", { session: buyerSession, csrf: otherSession.csrfToken }],
      ["cross-origin", { session: buyerSession, origin: "http://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const before = sideEffects();
      const response = await postOffer(listing.id, { amount_am: 40_000 }, auth);
      expect(response.status, label).toBe(403);
      await expectError(response, 403, "CSRF_INVALID");
      expect(sideEffects(), label).toEqual(before);
    }

    const allowed = await postOffer(listing.id, { amount_am: 40_000 });
    expect(allowed.status).toBe(201);
  });
});

describe("offer creation rate limit", () => {
  it("limits the same buyer to ten per minute with Retry-After and leaves other buyers free", async () => {
    fundAm(buyer, 60_000);
    const targets = Array.from({ length: 12 }, (_, index) =>
      createListingRow(harness.client, {
        seller,
        title: `Annonce limite ${index}`,
        askAm: 10_000,
        minOfferAm: 5_000,
        shippingAm: 0,
        initialAskAm: 10_000,
        priceDropEnabled: 0,
      }),
    );

    for (let index = 0; index < 10; index += 1) {
      const target = targets[index];
      if (target === undefined) {
        throw new Error(`missing rate-limit target ${index}`);
      }
      const response = await postOffer(target.id, { amount_am: 5_000 });
      expect(response.status, `offer ${index + 1}`).toBe(201);
    }

    const eleventh = targets[10];
    const twelfth = targets[11];
    if (eleventh === undefined || twelfth === undefined) {
      throw new Error("missing rate-limit targets");
    }
    const beforeDenied = sideEffects(eleventh.id);

    const denied = await postOffer(eleventh.id, { amount_am: 5_000 });
    await expectError(denied, 429, "RATE_LIMITED");
    const retryAfter = denied.headers.get("retry-after");
    expect(retryAfter).toMatch(/^\d+$/);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);

    expect(sideEffects(eleventh.id)).toEqual(beforeDenied);
    expect(countRows(harness.client, "offers")).toBe(10);

    const otherBuyer = createKycUser(harness.client, {
      email: "offers-authz-rate-other@example.com",
    });
    fundAm(otherBuyer, 10_000);
    const otherSession = createAuthSession(harness, otherBuyer);
    const allowed = await postOffer(twelfth.id, { amount_am: 5_000 }, { session: otherSession });
    expect(allowed.status).toBe(201);
    expect(getWalletBalances(harness.client, otherBuyer.id)).toMatchObject({
      amAvailable: 4_800,
      amHeld: 5_000,
    });
  });
});
