import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orders, reviews } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  DAY_MS,
  fetchCsrf,
  HOUR_MS,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M6-06 review security contract (manager-pinned, PLAN.md §9, §10; docs/API.md §1.4,
// §1.6, §1.7, §1.8, §8; docs/TESTING.md §5, §6.2, §6.10):
// - Only the order's buyer may review. Anonymous and suspended sessions -> 401
//   UNAUTHENTICATED. The seller, unrelated users, and a non-party admin -> 403
//   FORBIDDEN. Unknown order ids -> 404 NOT_FOUND without leaking the id.
// - The POST requires the session-bound CSRF token. Missing, wrong, another
//   session's token, and a cross-origin request -> 403 CSRF_INVALID.
// - The POST requires a UUID Idempotency-Key. Missing, empty, or malformed -> 422
//   VALIDATION_ERROR.
// - Every rejection leaves the order, reviews, audit rows, and idempotency rows
//   unchanged.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions,
// and the injected clock. Factory COMPLETED orders are read-only preconditions; no
// domain, service, or database mock.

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
  order: OrderRow;
  reviews: Array<typeof reviews.$inferSelect>;
  audit: number;
  idempotency: number;
};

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
let completedOrder: OrderRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Vendeur Avis",
    email: "order-reviews-authz-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Acheteur Avis",
    email: "order-reviews-authz-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  outsiderBuyer = createKycUser(harness.client, {
    name: "Acheteur Intrus",
    email: "order-reviews-authz-outsider-buyer@example.com",
  });
  outsiderBuyerSession = createAuthSession(harness, outsiderBuyer);
  outsiderSeller = createKycUser(harness.client, {
    name: "Vendeur Intrus",
    email: "order-reviews-authz-outsider-seller@example.com",
  });
  outsiderSellerSession = createAuthSession(harness, outsiderSeller);
  admin = createAdmin(harness.client, {
    name: "Admin Avis",
    email: "order-reviews-authz-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
  const suspended = createSuspendedUser(harness.client, {
    email: "order-reviews-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  const now = harness.clock.now();
  const listing = createListingRow(harness.client, {
    seller,
    title: "Annonce avis sécurité",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
    now,
  });
  completedOrder = createOrder(harness.client, {
    listing,
    buyer,
    status: "COMPLETED",
    now,
    createdAt: now - DAY_MS,
    shipByAt: now + DAY_MS,
    completedAt: now - HOUR_MS,
  });
});

afterEach(() => {
  harness.cleanup();
});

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

function readOrder(orderId: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (row === undefined) {
    throw new Error(`expected order ${orderId} to exist`);
  }
  return row;
}

function reviewsFor(orderId: string): Array<typeof reviews.$inferSelect> {
  return harness.client.db.select().from(reviews).where(eq(reviews.orderId, orderId)).all();
}

function snapshotState(orderId: string): StateSnapshot {
  return {
    order: readOrder(orderId),
    reviews: reviewsFor(orderId),
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
  };
}

async function postReview(
  auth: CallAuth,
  options: { orderId?: string; key?: string | null; json?: unknown } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, `/api/v1/orders/${options.orderId ?? completedOrder.id}/review`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    json: options.json ?? { rating: 5, comment: "Avis de sécurité." },
  });
}

describe("review authentication", () => {
  it("denies anonymous and suspended sessions with 401 and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);
    const anonymous: CallAuth = {
      session: null,
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    };

    for (const auth of [anonymous, { session: suspendedSession }] as const) {
      const before = snapshotState(completedOrder.id);
      await expectError(await postReview(auth), 401, "UNAUTHENTICATED");
      expect(snapshotState(completedOrder.id)).toEqual(before);
    }
  });
});

describe("review ownership", () => {
  it("denies the seller, outsiders, and a non-party admin with 403, and hides unknown orders", async () => {
    const before = snapshotState(completedOrder.id);

    for (const auth of [
      sellerSession,
      outsiderBuyerSession,
      outsiderSellerSession,
      adminSession,
    ] as const) {
      await expectError(await postReview({ session: auth }), 403, "FORBIDDEN");
      expect(snapshotState(completedOrder.id)).toEqual(before);
    }

    expect(readOrder(completedOrder.id).status).toBe("COMPLETED");
    expect(reviewsFor(completedOrder.id)).toEqual([]);

    const unknown = harness.crypto.randomUuid();
    const body = await expectError(
      await postReview({ session: buyerSession }, { orderId: unknown }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(snapshotState(completedOrder.id)).toEqual(before);
  });
});

describe("review idempotency key validation", () => {
  it("requires a UUID Idempotency-Key with no side effects", async () => {
    for (const key of [null, "", "not-a-uuid"] as const) {
      const before = snapshotState(completedOrder.id);
      await expectError(
        await postReview({ session: buyerSession }, { key }),
        422,
        "VALIDATION_ERROR",
      );
      expect(snapshotState(completedOrder.id)).toEqual(before);
    }
  });
});

describe("review CSRF protection", () => {
  it("requires the session-bound CSRF token", async () => {
    const before = snapshotState(completedOrder.id);

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(
      await postReview({ session: buyerSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState(completedOrder.id)).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: buyerSession, csrf: null }],
      ["wrong token", { session: buyerSession, csrf: "wrong-token" }],
      ["another session token", { session: buyerSession, csrf: sellerSession.csrfToken }],
      ["cross-origin request", { session: buyerSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postReview(auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(completedOrder.id), label).toEqual(before);
    }
  });
});
