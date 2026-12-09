import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { orders } from "../../src/db/schema.js";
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

// M6-02 fulfillment security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.6, §1.7, §1.8, §8; docs/TESTING.md §5, §6.2, §6.3, §6.10):
// - Ship is limited to the order seller; confirm is limited to the order buyer.
//   Anonymous and suspended sessions -> 401 UNAUTHENTICATED. Any other authenticated
//   actor (the other party, an unrelated buyer or seller, or a non-party admin) ->
//   403 FORBIDDEN. Unknown order ids -> 404 NOT_FOUND.
// - Both actions require the session-bound CSRF token. Missing, wrong, another
//   session's token, and a cross-origin request -> 403 CSRF_INVALID.
// - Both actions require a UUID Idempotency-Key. Missing or malformed -> 422
//   VALIDATION_ERROR.
// - Every rejection leaves the order status, carrier, tracking number, timestamps,
//   audit rows, idempotency rows, and ledger rows unchanged.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Factory orders are read-only preconditions; no
// domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type FulfillmentAction = "ship" | "confirm-delivery";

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
};

const SHIPPING_BODY = { carrier: "Amana", tracking_number: "TRK-AUTHZ-0001" };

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
let shippedOrderId: string;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Vendeur Fulfillment",
    email: "order-fulfillment-authz-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Acheteur Fulfillment",
    email: "order-fulfillment-authz-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  outsiderBuyer = createKycUser(harness.client, {
    name: "Acheteur Intrus",
    email: "order-fulfillment-authz-outsider-buyer@example.com",
  });
  outsiderBuyerSession = createAuthSession(harness, outsiderBuyer);
  outsiderSeller = createKycUser(harness.client, {
    name: "Vendeur Intrus",
    email: "order-fulfillment-authz-outsider-seller@example.com",
  });
  outsiderSellerSession = createAuthSession(harness, outsiderSeller);
  admin = createAdmin(harness.client, {
    name: "Admin Fulfillment",
    email: "order-fulfillment-authz-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
  const suspended = createSuspendedUser(harness.client, {
    email: "order-fulfillment-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  const now = harness.clock.now();
  const fundedListing = createListingRow(harness.client, {
    seller,
    title: "Annonce financement fulfillment",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });
  const shippedListing = createListingRow(harness.client, {
    seller,
    title: "Annonce expédition fulfillment",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });

  fundedOrderId = createOrder(harness.client, {
    listing: fundedListing,
    buyer,
    status: "FUNDED",
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
  }).id;
  shippedOrderId = createOrder(harness.client, {
    listing: shippedListing,
    buyer,
    status: "SHIPPED",
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
    carrier: "Amana",
    trackingNumber: "TRK-SHIPPED-1",
    shippedAt: now - HOUR_MS,
    autoConfirmAt: now + 14 * DAY_MS,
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

function globalCounts(): Omit<StateSnapshot, "order"> {
  return {
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    ledgerEntries: countRows(harness.client, "ledger_entries"),
  };
}

function snapshotState(orderId: string): StateSnapshot {
  return { order: readOrder(orderId), ...globalCounts() };
}

async function postAction(
  action: FulfillmentAction,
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

  return request(harness.app, `/api/v1/orders/${orderId}/${action}`, {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    ...(action === "ship" ? { json: SHIPPING_BODY } : {}),
  });
}

describe("fulfillment authentication", () => {
  it("denies anonymous ship and confirm with 401 UNAUTHENTICATED and no side effects", async () => {
    const csrf = await fetchCsrf(harness.app);

    for (const [action, orderId] of [
      ["ship", fundedOrderId],
      ["confirm-delivery", shippedOrderId],
    ] as const) {
      const before = snapshotState(orderId);
      await expectError(
        await postAction(action, orderId, {
          session: null,
          cookies: { [CSRF_COOKIE]: csrf.token },
          csrf: csrf.token,
        }),
        401,
        "UNAUTHENTICATED",
      );
      expect(snapshotState(orderId)).toEqual(before);
    }
  });

  it("denies suspended sessions with 401 UNAUTHENTICATED and no side effects", async () => {
    for (const [action, orderId] of [
      ["ship", fundedOrderId],
      ["confirm-delivery", shippedOrderId],
    ] as const) {
      const before = snapshotState(orderId);
      await expectError(
        await postAction(action, orderId, { session: suspendedSession }),
        401,
        "UNAUTHENTICATED",
      );
      expect(snapshotState(orderId)).toEqual(before);
    }
  });
});

describe("fulfillment ownership", () => {
  it("denies the buyer, outsiders, and a non-party admin on ship with 403", async () => {
    const before = snapshotState(fundedOrderId);

    for (const auth of [buyerSession, outsiderBuyerSession, outsiderSellerSession, adminSession]) {
      await expectError(
        await postAction("ship", fundedOrderId, { session: auth }),
        403,
        "FORBIDDEN",
      );
      expect(snapshotState(fundedOrderId)).toEqual(before);
    }

    expect(readOrder(fundedOrderId).status).toBe("FUNDED");
    expect(readOrder(fundedOrderId).carrier).toBeNull();
    expect(readOrder(fundedOrderId).trackingNumber).toBeNull();

    const unknown = harness.crypto.randomUuid();
    const countsBefore = globalCounts();
    const body = await expectError(
      await postAction("ship", unknown, { session: sellerSession }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(globalCounts()).toEqual(countsBefore);
  });

  it("denies the seller, outsiders, and a non-party admin on confirm with 403", async () => {
    const before = snapshotState(shippedOrderId);

    for (const auth of [sellerSession, outsiderBuyerSession, outsiderSellerSession, adminSession]) {
      await expectError(
        await postAction("confirm-delivery", shippedOrderId, { session: auth }),
        403,
        "FORBIDDEN",
      );
      expect(snapshotState(shippedOrderId)).toEqual(before);
    }

    expect(readOrder(shippedOrderId).status).toBe("SHIPPED");
    expect(readOrder(shippedOrderId).deliveredAt).toBeNull();

    const unknown = harness.crypto.randomUuid();
    const countsBefore = globalCounts();
    const body = await expectError(
      await postAction("confirm-delivery", unknown, { session: buyerSession }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(globalCounts()).toEqual(countsBefore);
  });
});

describe("fulfillment CSRF protection", () => {
  it("requires the session-bound CSRF token on ship", async () => {
    const before = snapshotState(fundedOrderId);

    // Control: the same session and CSRF token reach the route, so the 403s below
    // come from CSRF rejection rather than from a missing endpoint.
    await expectError(
      await postAction("ship", fundedOrderId, { session: sellerSession }, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState(fundedOrderId)).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: sellerSession, csrf: null }],
      ["wrong token", { session: sellerSession, csrf: "wrong-token" }],
      ["another session token", { session: sellerSession, csrf: buyerSession.csrfToken }],
      ["cross-origin request", { session: sellerSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postAction("ship", fundedOrderId, auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(fundedOrderId), label).toEqual(before);
    }
  });

  it("requires the session-bound CSRF token on confirm", async () => {
    const before = snapshotState(shippedOrderId);

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(
      await postAction(
        "confirm-delivery",
        shippedOrderId,
        { session: buyerSession },
        { key: null },
      ),
      422,
      "VALIDATION_ERROR",
    );
    expect(snapshotState(shippedOrderId)).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: buyerSession, csrf: null }],
      ["wrong token", { session: buyerSession, csrf: "wrong-token" }],
      ["another session token", { session: buyerSession, csrf: sellerSession.csrfToken }],
      ["cross-origin request", { session: buyerSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postAction("confirm-delivery", shippedOrderId, auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(shippedOrderId), label).toEqual(before);
    }
  });
});

describe("fulfillment idempotency key validation", () => {
  it("requires a UUID Idempotency-Key on both actions with no side effects", async () => {
    for (const [action, orderId] of [
      ["ship", fundedOrderId],
      ["confirm-delivery", shippedOrderId],
    ] as const) {
      const before = snapshotState(orderId);

      for (const key of [null, "", "not-a-uuid"] as const) {
        await expectError(
          await postAction(
            action,
            orderId,
            { session: action === "ship" ? sellerSession : buyerSession },
            { key },
          ),
          422,
          "VALIDATION_ERROR",
        );
        expect(snapshotState(orderId)).toEqual(before);
      }
    }
  });
});
