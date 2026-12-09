import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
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
  getBalances,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { PLATFORM_AM_ESCROW, PLATFORM_AM_REVENUE } from "../helpers/wallet.js";

// M6-03 cancellation security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.6, §1.7, §1.8, §8; docs/TESTING.md §5, §6.2, §6.3, §6.10):
// - Buyer POST /orders/:id/cancel is limited to the order buyer. Anonymous and
//   suspended sessions -> 401 UNAUTHENTICATED. The seller, an unrelated buyer or
//   seller, and an admin who is not the buyer -> 403 FORBIDDEN.
// - Admin POST /admin/orders/:id/cancel is admin-only. Every non-admin session ->
//   403 FORBIDDEN.
// - Unknown order ids -> 404 NOT_FOUND for the correct actor.
// - Both actions require the session-bound CSRF token. Missing, wrong, another
//   session's token, and a cross-origin request -> 403 CSRF_INVALID.
// - Both actions require a UUID Idempotency-Key. Missing or malformed -> 422
//   VALIDATION_ERROR.
// - Every rejection leaves the order row, audit rows, idempotency rows, balances,
//   escrow, and ledger row counts unchanged.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions,
// real CSRF, and the injected clock. Factory orders are read-only preconditions; no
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
  audit: number;
  idempotency: number;
  ledgerTransactions: number;
  ledgerEntries: number;
  buyer: ReturnType<typeof getBalances>;
  seller: ReturnType<typeof getBalances>;
  platformEscrow: number;
  platformRevenue: number;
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
let fundedOrderId: string;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Vendeur Annulation",
    email: "order-cancellation-authz-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Acheteur Annulation",
    email: "order-cancellation-authz-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  outsiderBuyer = createKycUser(harness.client, {
    name: "Acheteur Intrus",
    email: "order-cancellation-authz-outsider-buyer@example.com",
  });
  outsiderBuyerSession = createAuthSession(harness, outsiderBuyer);
  outsiderSeller = createKycUser(harness.client, {
    name: "Vendeur Intrus",
    email: "order-cancellation-authz-outsider-seller@example.com",
  });
  outsiderSellerSession = createAuthSession(harness, outsiderSeller);
  admin = createAdmin(harness.client, {
    name: "Admin Annulation",
    email: "order-cancellation-authz-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
  const suspended = createSuspendedUser(harness.client, {
    email: "order-cancellation-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  const now = harness.clock.now();
  const listing = createListingRow(harness.client, {
    seller,
    title: "Annonce annulation privée",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });
  fundedOrderId = createOrder(harness.client, {
    listing,
    buyer,
    status: "FUNDED",
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
  }).id;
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

function snapshotState(): StateSnapshot {
  const ledger = createLedgerService(harness.client);
  return {
    order: readOrder(fundedOrderId),
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    ledgerEntries: countRows(harness.client, "ledger_entries"),
    buyer: getBalances(harness.client, buyer.id),
    seller: getBalances(harness.client, seller.id),
    platformEscrow: ledger.getBalance(PLATFORM_AM_ESCROW),
    platformRevenue: ledger.getBalance(PLATFORM_AM_REVENUE),
  };
}

async function postBuyerCancel(
  orderId: string,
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

  return request(harness.app, `/api/v1/orders/${orderId}/cancel`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
  });
}

async function postAdminCancel(
  orderId: string,
  auth: CallAuth,
  options: { key?: string | null; json?: unknown } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, `/api/v1/admin/orders/${orderId}/cancel`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    json: options.json ?? { reason: "Annulation administrative" },
  });
}

describe("cancellation authentication", () => {
  it("denies anonymous buyer and admin cancellation with 401 and no side effects", async () => {
    const before = snapshotState();
    const csrf = await fetchCsrf(harness.app);
    const anonymous: CallAuth = {
      session: null,
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    };

    await expectError(await postBuyerCancel(fundedOrderId, anonymous), 401, "UNAUTHENTICATED");
    await expectError(await postAdminCancel(fundedOrderId, anonymous), 401, "UNAUTHENTICATED");

    expect(snapshotState()).toEqual(before);
  });

  it("denies suspended sessions on both endpoints with 401 and no side effects", async () => {
    const before = snapshotState();

    await expectError(
      await postBuyerCancel(fundedOrderId, { session: suspendedSession }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await postAdminCancel(fundedOrderId, { session: suspendedSession }),
      401,
      "UNAUTHENTICATED",
    );

    expect(snapshotState()).toEqual(before);
  });
});

describe("buyer cancellation ownership", () => {
  it("denies the seller, outsiders, and a non-buyer admin with 403 and no side effects", async () => {
    const before = snapshotState();

    for (const auth of [sellerSession, outsiderBuyerSession, outsiderSellerSession, adminSession]) {
      await expectError(await postBuyerCancel(fundedOrderId, { session: auth }), 403, "FORBIDDEN");
      expect(snapshotState()).toEqual(before);
    }

    expect(readOrder(fundedOrderId).status).toBe("FUNDED");
    expect(readOrder(fundedOrderId).cancelledAt).toBeNull();
    expect(readOrder(fundedOrderId).cancelReason).toBeNull();

    const unknown = harness.crypto.randomUuid();
    const body = await expectError(
      await postBuyerCancel(unknown, { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(snapshotState()).toEqual(before);
  });
});

describe("admin cancellation authorization", () => {
  it("denies buyers, sellers, and outsiders with 403 and no side effects", async () => {
    const before = snapshotState();

    for (const auth of [buyerSession, sellerSession, outsiderBuyerSession, outsiderSellerSession]) {
      await expectError(await postAdminCancel(fundedOrderId, { session: auth }), 403, "FORBIDDEN");
      expect(snapshotState()).toEqual(before);
    }

    expect(readOrder(fundedOrderId).status).toBe("FUNDED");

    const unknown = harness.crypto.randomUuid();
    const body = await expectError(
      await postAdminCancel(unknown, { session: adminSession }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(snapshotState()).toEqual(before);
  });
});

describe("cancellation CSRF protection", () => {
  it("requires the session-bound CSRF token on buyer cancellation", async () => {
    const before = snapshotState();

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(
      await postBuyerCancel(fundedOrderId, { session: buyerSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: buyerSession, csrf: null }],
      ["wrong token", { session: buyerSession, csrf: "wrong-token" }],
      ["another session token", { session: buyerSession, csrf: sellerSession.csrfToken }],
      ["cross-origin request", { session: buyerSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postBuyerCancel(fundedOrderId, auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(), label).toEqual(before);
    }
  });

  it("requires the session-bound CSRF token on admin cancellation", async () => {
    const before = snapshotState();

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(
      await postAdminCancel(fundedOrderId, { session: adminSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState()).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: adminSession, csrf: null }],
      ["wrong token", { session: adminSession, csrf: "wrong-token" }],
      ["another session token", { session: adminSession, csrf: buyerSession.csrfToken }],
      ["cross-origin request", { session: adminSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postAdminCancel(fundedOrderId, auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(), label).toEqual(before);
    }
  });
});

describe("cancellation idempotency key validation", () => {
  it("requires a UUID Idempotency-Key on buyer cancellation with no side effects", async () => {
    const before = snapshotState();

    for (const key of [null, "", "not-a-uuid"] as const) {
      await expectError(
        await postBuyerCancel(fundedOrderId, { session: buyerSession }, { key }),
        422,
        "VALIDATION_ERROR",
      );
      expect(snapshotState()).toEqual(before);
    }
  });

  it("requires a UUID Idempotency-Key on admin cancellation with no side effects", async () => {
    const before = snapshotState();

    for (const key of [null, "", "not-a-uuid"] as const) {
      await expectError(
        await postAdminCancel(fundedOrderId, { session: adminSession }, { key }),
        422,
        "VALIDATION_ERROR",
      );
      expect(snapshotState()).toEqual(before);
    }
  });
});
