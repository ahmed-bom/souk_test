import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  type ListingRow,
  type OrderDetail,
  type OrderListPage,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
  unwrapOrderDetail,
} from "../helpers/index.js";

// M6-01 order read security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.4, §1.8, §8; docs/TESTING.md §5, §6.3):
// - GET /orders, GET /orders/:id, and GET /admin/orders require a valid session.
//   Anonymous and suspended sessions -> 401 UNAUTHENTICATED.
// - Detail is limited to the order's buyer, its seller, and admins. Any other
//   authenticated user -> 403 FORBIDDEN and the error must not leak the order id,
//   listing title, amounts, or contact e-mail.
// - An unknown order id -> 404 NOT_FOUND for every authenticated role.
// - The user order list is always scoped to the caller, even for an admin. Role,
//   status, page, and limit parameters cannot widen it to another user's rows.
// - The admin order list is admin-only: non-admins -> 403 FORBIDDEN, including
//   search probes, and anonymous/suspended -> 401.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions, and
// the injected clock. Factory order rows are read-only preconditions. No domain,
// service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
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
let listing: ListingRow;
let orderId: string;
let orderTitle: string;
let orderTotalAm: number;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Vendeur Commandes",
    email: "orders-authz-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Acheteur Commandes",
    email: "orders-authz-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  outsiderBuyer = createKycUser(harness.client, {
    name: "Acheteur Intrus",
    email: "orders-authz-outsider-buyer@example.com",
  });
  outsiderBuyerSession = createAuthSession(harness, outsiderBuyer);
  outsiderSeller = createKycUser(harness.client, {
    name: "Vendeur Intrus",
    email: "orders-authz-outsider-seller@example.com",
  });
  outsiderSellerSession = createAuthSession(harness, outsiderSeller);
  admin = createAdmin(harness.client, {
    name: "Admin Commandes",
    email: "orders-authz-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);

  const suspended = createSuspendedUser(harness.client, {
    email: "orders-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  orderTitle = "Annonce commande privée";
  orderTotalAm = 53_000;
  listing = createListingRow(harness.client, {
    seller,
    title: orderTitle,
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
  });
  const order = createOrder(harness.client, {
    listing,
    buyer,
    now: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
  });
  orderId = order.id;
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

function getOrders(session: AuthSessionCookies | null, query = ""): Promise<Response> {
  return request(
    harness.app,
    `/api/v1/orders${query}`,
    session === null ? {} : { cookies: session.cookies },
  );
}

function getOrderDetail(session: AuthSessionCookies | null, id: string): Promise<Response> {
  return request(
    harness.app,
    `/api/v1/orders/${id}`,
    session === null ? {} : { cookies: session.cookies },
  );
}

function getAdminOrders(session: AuthSessionCookies | null, query = ""): Promise<Response> {
  return request(
    harness.app,
    `/api/v1/admin/orders${query}`,
    session === null ? {} : { cookies: session.cookies },
  );
}

function expectNoOrderLeak(body: unknown): void {
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(orderId);
  expect(serialized).not.toContain(listing.id);
  expect(serialized).not.toContain(orderTitle);
  expect(serialized).not.toContain(buyer.email);
  expect(serialized).not.toContain(seller.email);
  expect(serialized).not.toContain('"total_am"');
  expect(serialized).not.toContain('"item_price_am"');
  expect(serialized).not.toContain('"listing_title"');
  expect(serialized).not.toContain(`"${orderTotalAm}"`);
}

async function readDetail(session: AuthSessionCookies, id: string): Promise<OrderDetail> {
  const response = await getOrderDetail(session, id);
  expect(response.status).toBe(200);
  return unwrapOrderDetail(await response.json());
}

async function readList(session: AuthSessionCookies, query = ""): Promise<OrderListPage> {
  const response = await getOrders(session, query);
  expect(response.status).toBe(200);
  return (await response.json()) as OrderListPage;
}

describe("order read authentication", () => {
  it("denies anonymous list, detail, and admin list with 401 UNAUTHENTICATED", async () => {
    const listError = await expectError(await getOrders(null), 401, "UNAUTHENTICATED");
    expectNoOrderLeak(listError);

    const detailError = await expectError(
      await getOrderDetail(null, orderId),
      401,
      "UNAUTHENTICATED",
    );
    expectNoOrderLeak(detailError);

    const adminError = await expectError(
      await getAdminOrders(null, `?q=${encodeURIComponent(orderTitle)}`),
      401,
      "UNAUTHENTICATED",
    );
    expectNoOrderLeak(adminError);
  });

  it("denies a suspended account after its session is revoked", async () => {
    await expectError(await getOrders(suspendedSession), 401, "UNAUTHENTICATED");
    await expectError(await getOrderDetail(suspendedSession, orderId), 401, "UNAUTHENTICATED");
    await expectError(await getAdminOrders(suspendedSession), 401, "UNAUTHENTICATED");
  });
});

describe("order detail authorization", () => {
  it("lets the buyer, the seller, and an admin read the order", async () => {
    for (const [label, session] of [
      ["buyer", buyerSession],
      ["seller", sellerSession],
      ["admin", adminSession],
    ] as const) {
      const detail = await readDetail(session, orderId);
      expect(detail.id, label).toBe(orderId);
      expect(detail.buyer_id, label).toBe(buyer.id);
      expect(detail.seller_id, label).toBe(seller.id);
      expect(detail.item_price_am, label).toBe(50_000);
      expect(detail.total_am, label).toBe(orderTotalAm);
    }
  });

  it("denies an unrelated buyer and an unrelated seller with 403 FORBIDDEN", async () => {
    for (const session of [outsiderBuyerSession, outsiderSellerSession]) {
      const error = await expectError(await getOrderDetail(session, orderId), 403, "FORBIDDEN");
      expectNoOrderLeak(error);
    }
  });

  it("returns 404 NOT_FOUND for an unknown order to every authenticated role", async () => {
    // Control: the known order is readable, proving the route is reachable before the
    // unknown id is checked.
    const control = await readDetail(buyerSession, orderId);
    expect(control.id).toBe(orderId);

    for (const session of [
      buyerSession,
      sellerSession,
      outsiderBuyerSession,
      outsiderSellerSession,
      adminSession,
    ]) {
      const error = await expectError(
        await getOrderDetail(session, "order_missing"),
        404,
        "NOT_FOUND",
      );
      expectNoOrderLeak(error);
    }
  });
});

describe("user order list scoping", () => {
  it("never exposes another user's order through role, status, page, or limit", async () => {
    const ownListing = createListingRow(harness.client, {
      seller: outsiderSeller,
      title: "Annonce de l'attaquant",
      askAm: 40_000,
      minOfferAm: 20_000,
      shippingAm: 2_000,
      initialAskAm: 40_000,
      priceDropEnabled: 0,
    });
    const ownOrder = createOrder(harness.client, {
      listing: ownListing,
      buyer: outsiderBuyer,
      now: 1_700_000_500_000,
      createdAt: 1_700_000_500_000,
    });

    const queries = [
      "",
      "?role=buyer",
      "?role=seller",
      "?status=funded",
      "?role=buyer&status=funded",
      "?page=1&limit=50",
      "?role=buyer&page=2&limit=50",
      "?role=seller&page=1&limit=1",
    ];

    for (const query of queries) {
      const response = await getOrders(outsiderBuyerSession, query);
      expect(response.status, query).toBe(200);
      const page = (await response.json()) as OrderListPage;
      const serialized = JSON.stringify(page);
      expect(serialized, query).not.toContain(orderId);
      expect(serialized, query).not.toContain(listing.id);
      expect(serialized, query).not.toContain(orderTitle);
      expect(serialized, query).not.toContain(buyer.email);
      expect(serialized, query).not.toContain(seller.email);
      expect(serialized, query).not.toContain(`"item_price_am":50000`);
      expect(
        page.data.map((item) => item.id),
        query,
      ).not.toContain(orderId);
    }

    const own = await readList(outsiderBuyerSession, "?role=buyer");
    expect(own.total).toBe(1);
    expect(own.data.map((item) => item.id)).toEqual([ownOrder.id]);
  });

  it("keeps the user list scoped to an admin's own rows", async () => {
    const asBuyer = await readList(adminSession, "?role=buyer");
    const asSeller = await readList(adminSession, "?role=seller");
    const union = await readList(adminSession);

    expect(asBuyer.total).toBe(0);
    expect(asBuyer.data).toEqual([]);
    expect(asSeller.total).toBe(0);
    expect(asSeller.data).toEqual([]);
    expect(union.total).toBe(0);
    expect(union.data).toEqual([]);
    expect(JSON.stringify(union)).not.toContain(orderId);
  });

  it("does not accept role=admin on the user order list", async () => {
    const response = await getOrders(outsiderBuyerSession, "?role=admin");
    await expectError(response, 422, "VALIDATION_ERROR");
  });
});

describe("admin order list authorization", () => {
  it("lets an admin read every order", async () => {
    const response = await getAdminOrders(adminSession);
    expect(response.status).toBe(200);
    const page = (await response.json()) as OrderListPage;
    expect(page.total).toBe(countRows(harness.client, "orders"));
    expect(page.data.map((item) => item.id)).toContain(orderId);
    expect(page.data.find((item) => item.id === orderId)?.listing_title).toBe(orderTitle);
  });

  it.each([
    ["buyer", (): AuthSessionCookies => buyerSession],
    ["seller", (): AuthSessionCookies => sellerSession],
    ["outsider buyer", (): AuthSessionCookies => outsiderBuyerSession],
    ["outsider seller", (): AuthSessionCookies => outsiderSellerSession],
  ])("denies a non-admin %s with 403 FORBIDDEN", async (_label, session) => {
    const plain = await getAdminOrders(session());
    const error = await expectError(plain, 403, "FORBIDDEN");
    expectNoOrderLeak(error);

    const search = await getAdminOrders(session(), `?q=${encodeURIComponent(orderTitle)}`);
    const searchError = await expectError(search, 403, "FORBIDDEN");
    expectNoOrderLeak(searchError);
  });
});
