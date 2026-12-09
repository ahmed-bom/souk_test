import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { offers, orders } from "../../src/db/schema.js";
import { addBusinessDays } from "../../src/domain/business-days.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListingImage,
  createListing as createListingRow,
  createOrder,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  ORDER_DETAIL_KEYS,
  ORDER_LIST_ITEM_KEYS,
  ORDER_TIMELINE_EVENT_KEYS,
  type OrderDetail,
  type OrderListItem,
  type OrderListPage,
  type OrderRow,
  type OrderStatus,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
  unwrapOrderDetail,
} from "../helpers/index.js";
import { postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M6-01 order creation, list, and detail contract (manager-defined, PLAN.md §5.5,
// §6.4, §8.1, §8.3, §9; docs/API.md §8):
// - Orders are created only by an accepted buyer offer, an accepted seller counter, or
//   Buy Now. Creation writes exactly one FUNDED order, one ORDER_FUNDED audit event,
//   and the documented 3-business-day ship-by deadline. The offer/counter path uses the
//   offer row fee (2 AM); Buy Now uses the 1 AM fee and a null offer_id. The audit
//   actor is the seller for an accepted buyer offer and the buyer for an accepted
//   seller counter or Buy Now.
// - GET /orders is auth-only and always scoped to the caller: buyer rows with
//   role=buyer, seller rows with role=seller, and the union without role. Status is
//   lowercase, rows are newest first, pagination defaults to page 1 / limit 20, max 50,
//   and invalid pagination is rejected.
// - The list item shape is exactly id, listing_id, listing_title, offer_id, buyer_id,
//   seller_id, buyer_name, seller_name, item_price_am, shipping_am, total_am, fee_am,
//   status, ship_by_at, created_at. Contact e-mails never appear in a list response.
// - GET /orders/:id is wrapped in exactly { data: { order } } and adds
//   listing_image_path, buyer/seller contact objects, escrow_am,
//   carrier, tracking_number, shipped_at, delivered_at, auto_confirm_at,
//   dispute_window_ends_at, completed_at, cancelled_at, cancel_reason, dispute, review,
//   and the oldest-first timeline. escrow_am is total_am for FUNDED, SHIPPED,
//   DELIVERED, and DISPUTED, and zero for every terminal status. listing_image_path
//   is the public /media/listings/<file> URL of the first image, or null.
// - GET /admin/orders returns every order in the same list shape and supports status
//   and q searches over order id, listing title, and buyer/seller name or e-mail.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. M5 funding actions run through the real routes;
// order rows created directly by the factory are read-only preconditions for list,
// pagination, and status-filter behavior. No domain, service, or database mock.

const AM = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const OFFER_FEE = 2 * AM;
const COUNTER_AMOUNT = 45_000;
const BUY_NOW_FEE = 1 * AM;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type OrderResponse = {
  data: {
    order: {
      id: string;
      listing_id: string;
      offer_id: string | null;
      item_price_am: number;
      total_am: number;
      fee_am: number;
    };
  };
};

const OPEN_ORDER_STATUSES = new Set<OrderStatus>(["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"]);

type ListQuery = {
  role?: "buyer" | "seller";
  status?: string;
  page?: number;
  limit?: number;
};

function queryString(query: ListQuery = {}): string {
  const params = new URLSearchParams();
  if (query.role !== undefined) {
    params.set("role", query.role);
  }
  if (query.status !== undefined) {
    params.set("status", query.status);
  }
  if (query.page !== undefined) {
    params.set("page", String(query.page));
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  const suffix = params.toString();
  return suffix === "" ? "" : `?${suffix}`;
}

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let admin: UserRow;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "orders-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "orders-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  admin = createAdmin(harness.client, {
    name: "Admin Commandes",
    email: "orders-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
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

function addListing(
  owner: UserRow = seller,
  overrides: Partial<Parameters<typeof createListingRow>[1]> = {},
): ListingRow {
  return createListingRow(harness.client, {
    seller: owner,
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

function readOrder(id: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected order ${id} to exist`);
  }
  return row;
}

function futureShipByAt(): number {
  return harness.clock.now() + DAY_MS;
}

function listOfferIds(): string[] {
  return harness.client.db
    .select({ id: offers.id })
    .from(offers)
    .all()
    .map((row) => row.id);
}

async function postWithIdempotency(
  path: string,
  session: AuthSessionCookies,
  json?: unknown,
): Promise<Response> {
  return request(harness.app, path, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    ...(json === undefined ? {} : { json }),
  });
}

async function createOfferThroughApi(
  listingId: string,
  amountAm = OFFER_AMOUNT,
  session: AuthSessionCookies = buyerSession,
): Promise<OfferRow> {
  const response = await postWithIdempotency(`/api/v1/listings/${listingId}/offers`, session, {
    amount_am: amountAm,
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function createCounterThroughApi(
  offerId: string,
  amountAm = COUNTER_AMOUNT,
): Promise<OfferRow> {
  const response = await postWithIdempotency(`/api/v1/offers/${offerId}/counter`, sellerSession, {
    amount_am: amountAm,
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function acceptOffer(offerId: string): Promise<Response> {
  return postWithIdempotency(`/api/v1/offers/${offerId}/accept`, sellerSession);
}

async function acceptCounter(counterId: string): Promise<Response> {
  return postWithIdempotency(`/api/v1/offers/${counterId}/counter-accept`, buyerSession);
}

async function buyNow(listingId: string): Promise<Response> {
  return postWithIdempotency(`/api/v1/listings/${listingId}/buy-now`, buyerSession);
}

async function rejectOffer(offerId: string): Promise<Response> {
  return postWithIdempotency(`/api/v1/offers/${offerId}/reject`, sellerSession);
}

async function withdrawOffer(offerId: string): Promise<Response> {
  return postWithIdempotency(`/api/v1/offers/${offerId}/withdraw`, buyerSession);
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

async function listOrders(
  session: AuthSessionCookies,
  query: ListQuery = {},
): Promise<OrderListPage> {
  const response = await request(harness.app, `/api/v1/orders${queryString(query)}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as OrderListPage;
}

async function readOrderDetail(
  session: AuthSessionCookies,
  orderId: string,
): Promise<{ body: unknown; detail: OrderDetail }> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as unknown;
  return { body, detail: unwrapOrderDetail(body) };
}

async function listAdminOrders(
  session: AuthSessionCookies,
  query: ListQuery = {},
): Promise<OrderListPage> {
  const response = await request(harness.app, `/api/v1/admin/orders${queryString(query)}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as OrderListPage;
}

function ids(page: OrderListPage): string[] {
  return page.data.map((item) => item.id);
}

function expectListShape(page: OrderListPage): void {
  expect(Object.keys(page).sort()).toEqual(["data", "limit", "page", "total"]);
  for (const item of page.data) {
    expect(Object.keys(item).sort()).toEqual(ORDER_LIST_ITEM_KEYS);
    expect(item.total_am).toBe(item.item_price_am + item.shipping_am);
    expect(item.status).toBe(item.status.toLowerCase());
  }
}

function expectDetailShape(detail: OrderDetail): void {
  expect(Object.keys(detail).sort()).toEqual(ORDER_DETAIL_KEYS);
  expect(detail.total_am).toBe(detail.item_price_am + detail.shipping_am);
  expect(detail.status).toBe(detail.status.toLowerCase());
  expect(Object.keys(detail.buyer).sort()).toEqual(["email", "id", "name"]);
  expect(Object.keys(detail.seller).sort()).toEqual(["email", "id", "name"]);
  expect(detail.dispute).toBeNull();
  expect(detail.review).toBeNull();
}

function expectListingImagePath(path: string | null, basename: string): void {
  expect(path).toMatch(/^\/media\/listings\//);
  expect(path).toContain(basename);
}

function expectNoSecrets(body: unknown, sessions: readonly AuthSessionCookies[]): void {
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain("password_hash");
  expect(serialized).not.toContain("token_hash");
  expect(serialized).not.toContain("test-password-hash");
  for (const session of sessions) {
    expect(serialized).not.toContain(session.sessionToken);
    expect(serialized).not.toContain(session.csrfToken);
  }
}

function expectFundedTimeline(
  detail: OrderDetail,
  expected: { at: number; actorId: string },
): void {
  expect(Array.isArray(detail.timeline)).toBe(true);
  expect(detail.timeline).toHaveLength(1);
  const event = detail.timeline[0];
  if (event === undefined) {
    throw new Error("expected one ORDER_FUNDED timeline event");
  }
  expect(Object.keys(event).sort()).toEqual(ORDER_TIMELINE_EVENT_KEYS);
  expect(event.type).toBe("ORDER_FUNDED");
  expect(event.at).toBe(expected.at);
  expect(event.actor_id).toBe(expected.actorId);
  expect(event.metadata).not.toBeNull();
  expect(typeof event.metadata).toBe("object");
  expect(Array.isArray(event.metadata)).toBe(false);
}

describe("order creation from accepted offers, counters, and Buy Now", () => {
  it("creates a FUNDED order from an accepted buyer offer for both parties", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing(seller, { title: "Vélo accepté offre" });
    createListingImage(harness.client, {
      listing,
      path: "listings/order-detail-offer.webp",
      sortOrder: 0,
    });
    const offer = await createOfferThroughApi(listing.id);
    harness.advanceClockMs(2 * HOUR_MS);
    const fundedAt = harness.clock.now();

    const response = await acceptOffer(offer.id);
    expect(response.status).toBe(201);
    const responseBody = (await response.json()) as OrderResponse;
    const orderId = responseBody.data.order.id;
    expect(responseBody.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: offer.id,
      item_price_am: OFFER_AMOUNT,
      total_am: OFFER_AMOUNT + SHIPPING,
      fee_am: OFFER_FEE,
    });
    const order = readOrder(orderId);
    expect(order).toMatchObject({
      status: "FUNDED",
      buyerId: buyer.id,
      sellerId: seller.id,
      offerId: offer.id,
      itemPriceAm: OFFER_AMOUNT,
      shippingAm: SHIPPING,
      totalAm: OFFER_AMOUNT + SHIPPING,
      feeAm: OFFER_FEE,
      shipByAt: addBusinessDays(fundedAt, 3),
      createdAt: fundedAt,
    });
    expect(countRows(harness.client, "orders")).toBe(1);

    for (const [label, session] of [
      ["buyer", buyerSession],
      ["seller", sellerSession],
    ] as const) {
      const { body, detail } = await readOrderDetail(session, orderId);
      expectDetailShape(detail);
      expect(detail, label).toMatchObject({
        id: orderId,
        listing_id: listing.id,
        listing_title: "Vélo accepté offre",
        offer_id: offer.id,
        buyer_id: buyer.id,
        seller_id: seller.id,
        buyer_name: buyer.name,
        seller_name: seller.name,
        item_price_am: OFFER_AMOUNT,
        shipping_am: SHIPPING,
        total_am: OFFER_AMOUNT + SHIPPING,
        fee_am: OFFER_FEE,
        status: "funded",
        ship_by_at: addBusinessDays(fundedAt, 3),
        created_at: fundedAt,
        escrow_am: OFFER_AMOUNT + SHIPPING,
        buyer: { id: buyer.id, name: buyer.name, email: buyer.email },
        seller: { id: seller.id, name: seller.name, email: seller.email },
        carrier: null,
        tracking_number: null,
        shipped_at: null,
        delivered_at: null,
        auto_confirm_at: null,
        dispute_window_ends_at: null,
        completed_at: null,
        cancelled_at: null,
        cancel_reason: null,
      });
      expectListingImagePath(detail.listing_image_path, "order-detail-offer.webp");
      expectFundedTimeline(detail, { at: fundedAt, actorId: seller.id });
      expectNoSecrets(body, [buyerSession, sellerSession]);
    }
  });

  it("creates a FUNDED order from an accepted seller counter using the counter row", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing(seller, { title: "Vélo contre-offre acceptée" });
    const parent = await createOfferThroughApi(listing.id);
    harness.advanceClockMs(HOUR_MS);
    const counter = await createCounterThroughApi(parent.id);
    expect(readOffer(parent.id).status).toBe("COUNTERED");
    harness.advanceClockMs(2 * HOUR_MS);
    const fundedAt = harness.clock.now();

    const response = await acceptCounter(counter.id);
    expect(response.status).toBe(201);
    const responseBody = (await response.json()) as OrderResponse;
    const orderId = responseBody.data.order.id;
    expect(responseBody.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: counter.id,
      item_price_am: COUNTER_AMOUNT,
      total_am: COUNTER_AMOUNT + SHIPPING,
      fee_am: OFFER_FEE,
    });
    const order = readOrder(orderId);
    expect(order).toMatchObject({
      status: "FUNDED",
      offerId: counter.id,
      itemPriceAm: COUNTER_AMOUNT,
      shippingAm: SHIPPING,
      totalAm: COUNTER_AMOUNT + SHIPPING,
      feeAm: OFFER_FEE,
      shipByAt: addBusinessDays(fundedAt, 3),
      createdAt: fundedAt,
    });
    expect(order.offerId).not.toBe(parent.id);
    expect(countRows(harness.client, "orders")).toBe(1);

    for (const [label, session] of [
      ["buyer", buyerSession],
      ["seller", sellerSession],
    ] as const) {
      const { body, detail } = await readOrderDetail(session, orderId);
      expectDetailShape(detail);
      expect(detail, label).toMatchObject({
        id: orderId,
        listing_id: listing.id,
        listing_title: "Vélo contre-offre acceptée",
        offer_id: counter.id,
        buyer_id: buyer.id,
        seller_id: seller.id,
        buyer_name: buyer.name,
        seller_name: seller.name,
        item_price_am: COUNTER_AMOUNT,
        shipping_am: SHIPPING,
        total_am: COUNTER_AMOUNT + SHIPPING,
        fee_am: OFFER_FEE,
        status: "funded",
        ship_by_at: addBusinessDays(fundedAt, 3),
        created_at: fundedAt,
        escrow_am: COUNTER_AMOUNT + SHIPPING,
        buyer: { id: buyer.id, name: buyer.name, email: buyer.email },
        seller: { id: seller.id, name: seller.name, email: seller.email },
      });
      expectFundedTimeline(detail, { at: fundedAt, actorId: buyer.id });
      expectNoSecrets(body, [buyerSession, sellerSession]);
    }
  });

  it("creates a FUNDED order from Buy Now with a null offer and the 1 AM fee", async () => {
    fundAm(buyer, 60_000);
    const listing = addListing(seller, { title: "Vélo achat immédiat" });
    harness.advanceClockMs(HOUR_MS);
    const fundedAt = harness.clock.now();

    const response = await buyNow(listing.id);
    expect(response.status).toBe(201);
    const responseBody = (await response.json()) as OrderResponse;
    const orderId = responseBody.data.order.id;
    expect(responseBody.data.order).toMatchObject({
      listing_id: listing.id,
      offer_id: null,
      item_price_am: ASK,
      total_am: ASK + SHIPPING,
      fee_am: BUY_NOW_FEE,
    });
    const order = readOrder(orderId);
    expect(order).toMatchObject({
      status: "FUNDED",
      offerId: null,
      itemPriceAm: ASK,
      shippingAm: SHIPPING,
      totalAm: ASK + SHIPPING,
      feeAm: BUY_NOW_FEE,
      shipByAt: addBusinessDays(fundedAt, 3),
      createdAt: fundedAt,
    });
    expect(countRows(harness.client, "orders")).toBe(1);

    for (const [label, session] of [
      ["buyer", buyerSession],
      ["seller", sellerSession],
    ] as const) {
      const { body, detail } = await readOrderDetail(session, orderId);
      expectDetailShape(detail);
      expect(detail, label).toMatchObject({
        id: orderId,
        listing_id: listing.id,
        listing_title: "Vélo achat immédiat",
        offer_id: null,
        buyer_id: buyer.id,
        seller_id: seller.id,
        buyer_name: buyer.name,
        seller_name: seller.name,
        item_price_am: ASK,
        shipping_am: SHIPPING,
        total_am: ASK + SHIPPING,
        fee_am: BUY_NOW_FEE,
        status: "funded",
        ship_by_at: addBusinessDays(fundedAt, 3),
        created_at: fundedAt,
        escrow_am: ASK + SHIPPING,
        buyer: { id: buyer.id, name: buyer.name, email: buyer.email },
        seller: { id: seller.id, name: seller.name, email: seller.email },
      });
      expectFundedTimeline(detail, { at: fundedAt, actorId: buyer.id });
      expectNoSecrets(body, [buyerSession, sellerSession]);
    }
  });

  it("creates no order for pending, rejected, or withdrawn offers", async () => {
    fundAm(buyer, 60_000);

    const pendingListing = addListing(seller, { title: "Offre en attente" });
    const pendingOffer = await createOfferThroughApi(pendingListing.id);
    expect(readOffer(pendingOffer.id).status).toBe("PENDING");
    expect(countRows(harness.client, "orders")).toBe(0);
    const pendingBuyerList = await listOrders(buyerSession);
    expect(pendingBuyerList.data).toEqual([]);
    expect(pendingBuyerList.total).toBe(0);

    const rejectedResponse = await rejectOffer(pendingOffer.id);
    expect(rejectedResponse.status).toBe(200);
    expect(readOffer(pendingOffer.id).status).toBe("REJECTED");
    expect(countRows(harness.client, "orders")).toBe(0);

    const rejectedListing = addListing(seller, { title: "Offre refusée" });
    const rejectedOffer = await createOfferThroughApi(rejectedListing.id);
    const secondRejectResponse = await rejectOffer(rejectedOffer.id);
    expect(secondRejectResponse.status).toBe(200);
    expect(readOffer(rejectedOffer.id).status).toBe("REJECTED");

    const withdrawnListing = addListing(seller, { title: "Offre retirée" });
    const withdrawnOffer = await createOfferThroughApi(withdrawnListing.id);
    const withdrawnResponse = await withdrawOffer(withdrawnOffer.id);
    expect(withdrawnResponse.status).toBe(200);
    expect(readOffer(withdrawnOffer.id).status).toBe("WITHDRAWN");

    expect(countRows(harness.client, "orders")).toBe(0);
    expect(listOfferIds().length).toBe(3);

    const buyerList = await listOrders(buyerSession);
    expect(buyerList.data).toEqual([]);
    expect(buyerList.total).toBe(0);

    const sellerList = await listOrders(sellerSession);
    expect(sellerList.data).toEqual([]);
    expect(sellerList.total).toBe(0);
  });
});

describe("order list item contract and scoping", () => {
  it("returns the exact list fields with names and title but no contact e-mails", async () => {
    const createdAt = 1_700_000_000_000;
    const shipByAt = futureShipByAt();
    const listing = addListing(seller, { title: "Vélo contrat de liste" });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      now: createdAt,
      createdAt,
      shipByAt,
    });

    const page = await listOrders(buyerSession, { role: "buyer", limit: 50 });
    expectListShape(page);
    expect(page.page).toBe(1);
    expect(page.limit).toBe(50);
    expect(page.total).toBe(1);

    const item = page.data[0];
    if (item === undefined) {
      throw new Error("expected one order list item");
    }
    expect(item).toEqual({
      id: order.id,
      listing_id: listing.id,
      listing_title: "Vélo contrat de liste",
      offer_id: null,
      buyer_id: buyer.id,
      seller_id: seller.id,
      buyer_name: buyer.name,
      seller_name: seller.name,
      item_price_am: ASK,
      shipping_am: SHIPPING,
      total_am: ASK + SHIPPING,
      fee_am: BUY_NOW_FEE,
      status: "funded",
      ship_by_at: shipByAt,
      created_at: createdAt,
    } satisfies OrderListItem);

    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain(buyer.email);
    expect(serialized).not.toContain(seller.email);
    expect(serialized).not.toContain("escrow_am");
    expect(serialized).not.toContain("timeline");
    expect(serialized).not.toContain('buyer"');
    expect(serialized).not.toContain('seller"');
  });

  it("shows only the caller's buyer rows and only the caller's seller rows", async () => {
    const otherBuyer = createKycUser(harness.client, {
      name: "Autre Acheteur",
      email: "orders-other-buyer@example.com",
    });
    const otherSeller = createKycUser(harness.client, {
      name: "Autre Vendeur",
      email: "orders-other-seller@example.com",
    });
    const buyerOrder = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande acheteur" }),
      buyer,
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });
    const sellerOrder = createOrder(harness.client, {
      listing: addListing(buyer, { title: "Commande vendeur" }),
      buyer: otherBuyer,
      now: 1_700_000_002_000,
      createdAt: 1_700_000_002_000,
      shipByAt: futureShipByAt(),
    });
    const foreignOrder = createOrder(harness.client, {
      listing: addListing(otherSeller, { title: "Commande étrangère" }),
      buyer: otherBuyer,
      now: 1_700_000_003_000,
      createdAt: 1_700_000_003_000,
      shipByAt: futureShipByAt(),
    });

    const buyerRows = await listOrders(buyerSession, { role: "buyer", limit: 50 });
    expect(ids(buyerRows)).toEqual([buyerOrder.id]);
    expect(ids(buyerRows)).not.toContain(sellerOrder.id);
    expect(ids(buyerRows)).not.toContain(foreignOrder.id);

    const sellerRows = await listOrders(sellerSession, { role: "seller", limit: 50 });
    expect(ids(sellerRows)).toEqual([buyerOrder.id]);
    expect(ids(sellerRows)).not.toContain(sellerOrder.id);
    expect(ids(sellerRows)).not.toContain(foreignOrder.id);

    const otherBuyerRows = await listOrders(createAuthSession(harness, otherBuyer), {
      role: "buyer",
      limit: 50,
    });
    expect(ids(otherBuyerRows)).toEqual([foreignOrder.id, sellerOrder.id]);
    expect(otherBuyerRows.total).toBe(2);
  });

  it("returns the union without role and the filtered set with role for a user on both sides", async () => {
    const both = createKycUser(harness.client, {
      name: "Utilisateur Mixte",
      email: "orders-both@example.com",
    });
    const bothSession = createAuthSession(harness, both);
    const otherBuyer = createKycUser(harness.client, {
      name: "Acheteur Tiers",
      email: "orders-both-other-buyer@example.com",
    });
    const otherSeller = createKycUser(harness.client, {
      name: "Vendeur Tiers",
      email: "orders-both-other-seller@example.com",
    });

    const purchased = createOrder(harness.client, {
      listing: addListing(otherSeller, { title: "Achat du mixte" }),
      buyer: both,
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });
    const sold = createOrder(harness.client, {
      listing: addListing(both, { title: "Vente du mixte" }),
      buyer: otherBuyer,
      now: 1_700_000_002_000,
      createdAt: 1_700_000_002_000,
      shipByAt: futureShipByAt(),
    });
    const unrelated = createOrder(harness.client, {
      listing: addListing(otherSeller, { title: "Commande non liée" }),
      buyer: otherBuyer,
      now: 1_700_000_003_000,
      createdAt: 1_700_000_003_000,
      shipByAt: futureShipByAt(),
    });

    const union = await listOrders(bothSession, { limit: 50 });
    expect(ids(union)).toEqual([sold.id, purchased.id]);
    expect(union.total).toBe(2);
    expect(ids(union)).not.toContain(unrelated.id);

    const asBuyer = await listOrders(bothSession, { role: "buyer", limit: 50 });
    expect(ids(asBuyer)).toEqual([purchased.id]);
    expect(asBuyer.total).toBe(1);

    const asSeller = await listOrders(bothSession, { role: "seller", limit: 50 });
    expect(ids(asSeller)).toEqual([sold.id]);
    expect(asSeller.total).toBe(1);
  });

  it("scopes an admin account to its own rows on the user order list", async () => {
    createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande hors admin" }),
      buyer,
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });

    const asBuyer = await listOrders(adminSession, { role: "buyer" });
    const asSeller = await listOrders(adminSession, { role: "seller" });
    const union = await listOrders(adminSession);

    expect(asBuyer.total).toBe(0);
    expect(asBuyer.data).toEqual([]);
    expect(asSeller.total).toBe(0);
    expect(asSeller.data).toEqual([]);
    expect(union.total).toBe(0);
    expect(union.data).toEqual([]);
  });

  it("filters by lowercase status and rejects an uppercase status", async () => {
    const funded = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande financée" }),
      buyer,
      status: "FUNDED",
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });
    const shipped = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande expédiée" }),
      buyer,
      status: "SHIPPED",
      now: 1_700_000_002_000,
      createdAt: 1_700_000_002_000,
    });
    const cancelled = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande annulée" }),
      buyer,
      status: "CANCELLED",
      now: 1_700_000_003_000,
      createdAt: 1_700_000_003_000,
    });

    const fundedPage = await listOrders(buyerSession, { role: "buyer", status: "funded" });
    expect(ids(fundedPage)).toEqual([funded.id]);
    expect(fundedPage.total).toBe(1);

    const shippedPage = await listOrders(buyerSession, { status: "shipped" });
    expect(ids(shippedPage)).toEqual([shipped.id]);
    expect(shippedPage.total).toBe(1);

    const cancelledPage = await listOrders(buyerSession, { role: "buyer", status: "cancelled" });
    expect(ids(cancelledPage)).toEqual([cancelled.id]);
    expect(cancelledPage.total).toBe(1);

    const uppercase = await request(harness.app, "/api/v1/orders?status=FUNDED", {
      cookies: buyerSession.cookies,
    });
    await expectError(uppercase, 422, "VALIDATION_ERROR");
  });

  it("orders newest first and paginates with defaults, max 50, and validation", async () => {
    const base = 1_700_000_000_000;
    const created = Array.from({ length: 25 }, (_, index) => {
      const createdAt = base + index * 1_000;
      return createOrder(harness.client, {
        listing: addListing(seller, { title: `Commande paginée ${index}` }),
        buyer,
        now: createdAt,
        createdAt,
        shipByAt: futureShipByAt(),
      });
    });
    const newestFirst = [...created].reverse().map((order) => order.id);

    const first = await listOrders(buyerSession, { role: "buyer" });
    expectListShape(first);
    expect(first.page).toBe(1);
    expect(first.limit).toBe(20);
    expect(first.total).toBe(25);
    expect(ids(first)).toEqual(newestFirst.slice(0, 20));

    const second = await listOrders(buyerSession, { role: "buyer", page: 2, limit: 10 });
    expect(second.page).toBe(2);
    expect(second.limit).toBe(10);
    expect(second.total).toBe(25);
    expect(ids(second)).toEqual(newestFirst.slice(10, 20));

    const third = await listOrders(buyerSession, { role: "buyer", page: 3, limit: 10 });
    expect(third.page).toBe(3);
    expect(third.limit).toBe(10);
    expect(third.total).toBe(25);
    expect(ids(third)).toEqual(newestFirst.slice(20, 25));

    const maximum = await listOrders(buyerSession, { role: "buyer", limit: 50 });
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(25);
    expect(ids(maximum)).toEqual(newestFirst);

    const beyond = await listOrders(buyerSession, { role: "buyer", page: 4, limit: 10 });
    expect(beyond.page).toBe(4);
    expect(beyond.total).toBe(25);
    expect(beyond.data).toEqual([]);

    const seen = new Set([...ids(first), ...ids(second), ...ids(third)]);
    expect(seen.size).toBe(25);

    const limitTooHigh = await request(harness.app, "/api/v1/orders?limit=51", {
      cookies: buyerSession.cookies,
    });
    await expectError(limitTooHigh, 422, "VALIDATION_ERROR");

    const pageZero = await request(harness.app, "/api/v1/orders?page=0", {
      cookies: buyerSession.cookies,
    });
    await expectError(pageZero, 422, "VALIDATION_ERROR");

    const badRole = await request(harness.app, "/api/v1/orders?role=admin", {
      cookies: buyerSession.cookies,
    });
    await expectError(badRole, 422, "VALIDATION_ERROR");
  });
});

describe("order detail read contract", () => {
  it("wraps the order in exactly data.order", async () => {
    const listing = addListing(seller, { title: "Commande enveloppe" });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      now: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      shipByAt: futureShipByAt(),
    });

    const { body } = await readOrderDetail(buyerSession, order.id);
    expect(Object.keys(body as Record<string, unknown>).sort()).toEqual(["data"]);
    const data = (body as { data: Record<string, unknown> }).data;
    expect(Object.keys(data).sort()).toEqual(["order"]);
    expect(data.order).toMatchObject({ id: order.id });
  });

  it.each([
    "FUNDED",
    "SHIPPED",
    "DELIVERED",
    "DISPUTED",
    "REFUNDED",
    "COMPLETED",
    "SPLIT",
    "CANCELLED",
  ] as const)("reports escrow for a %s order", async (status) => {
    const createdAt = 1_700_000_000_000;
    const listing = addListing(seller, { title: `Commande statut ${status}` });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      status,
      now: createdAt,
      createdAt,
      ...(status === "FUNDED" ? { shipByAt: futureShipByAt() } : {}),
    });

    const { detail } = await readOrderDetail(buyerSession, order.id);
    expectDetailShape(detail);
    expect(detail.id).toBe(order.id);
    expect(detail.status).toBe(status.toLowerCase());
    expect(detail.escrow_am).toBe(OPEN_ORDER_STATUSES.has(status) ? order.totalAm : 0);
    expect(detail.carrier).toBeNull();
    expect(detail.tracking_number).toBeNull();
    expect(detail.shipped_at).toBeNull();
    expect(detail.delivered_at).toBeNull();
    expect(detail.auto_confirm_at).toBeNull();
    expect(detail.dispute_window_ends_at).toBeNull();
    expect(detail.completed_at).toBeNull();
    expect(detail.cancelled_at).toBeNull();
    expect(detail.cancel_reason).toBeNull();
    expect(detail.dispute).toBeNull();
    expect(detail.review).toBeNull();
  });

  it("exposes buyer and seller contact e-mails but never password or session secrets", async () => {
    const listing = addListing(seller, { title: "Commande contacts" });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      now: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      shipByAt: futureShipByAt(),
    });

    for (const session of [buyerSession, sellerSession, adminSession]) {
      const { body, detail } = await readOrderDetail(session, order.id);
      expect(detail.buyer).toEqual({ id: buyer.id, name: buyer.name, email: buyer.email });
      expect(detail.seller).toEqual({ id: seller.id, name: seller.name, email: seller.email });
      expect(JSON.stringify(body)).toContain(buyer.email);
      expect(JSON.stringify(body)).toContain(seller.email);
      expectNoSecrets(body, [buyerSession, sellerSession]);
    }
  });

  it("returns the first listing image path", async () => {
    const listing = addListing(seller, { title: "Commande avec image" });
    createListingImage(harness.client, {
      listing,
      path: "listings/order-detail-image.webp",
      sortOrder: 0,
    });
    createListingImage(harness.client, {
      listing,
      path: "listings/order-detail-image-second.webp",
      sortOrder: 1,
    });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      now: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      shipByAt: futureShipByAt(),
    });

    const { detail } = await readOrderDetail(buyerSession, order.id);
    expectListingImagePath(detail.listing_image_path, "order-detail-image.webp");
    expect(detail.listing_image_path).not.toContain("second");
  });

  it("keeps the listing title from the order's listing", async () => {
    const listing = addListing(seller, { title: "Vélo titre commande" });
    const order = createOrder(harness.client, {
      listing,
      buyer,
      now: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      shipByAt: futureShipByAt(),
    });

    const { detail } = await readOrderDetail(buyerSession, order.id);
    expect(detail.listing_id).toBe(listing.id);
    expect(detail.listing_title).toBe("Vélo titre commande");
    expect(detail.buyer_id).toBe(buyer.id);
    expect(detail.seller_id).toBe(seller.id);
    expect(detail.buyer_name).toBe(buyer.name);
    expect(detail.seller_name).toBe(seller.name);
  });
});

describe("admin order list", () => {
  it("returns every order in the same list shape, newest first, with pagination", async () => {
    const older = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande admin ancienne" }),
      buyer,
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });
    const newer = createOrder(harness.client, {
      listing: addListing(seller, { title: "Commande admin récente" }),
      buyer,
      now: 1_700_000_002_000,
      createdAt: 1_700_000_002_000,
      shipByAt: futureShipByAt(),
    });

    const page = await listAdminOrders(adminSession);
    expectListShape(page);
    expect(page.page).toBe(1);
    expect(page.limit).toBe(20);
    expect(page.total).toBe(2);
    expect(ids(page)).toEqual([newer.id, older.id]);

    const firstPage = await listAdminOrders(adminSession, { limit: 1, page: 1 });
    expect(ids(firstPage)).toEqual([newer.id]);
    expect(firstPage.total).toBe(2);

    const secondPage = await listAdminOrders(adminSession, { limit: 1, page: 2 });
    expect(ids(secondPage)).toEqual([older.id]);
    expect(secondPage.total).toBe(2);
  });

  it("filters by status and searches id, title, buyer/seller name, and e-mail", async () => {
    const alphaBuyer = createKycUser(harness.client, {
      name: "Acheteur Alpha Unique",
      email: "alpha.acheteur@example.com",
    });
    const alphaSeller = createKycUser(harness.client, {
      name: "Vendeur Alpha Unique",
      email: "alpha.vendeur@example.com",
    });
    const betaBuyer = createKycUser(harness.client, {
      name: "Acheteur Beta Unique",
      email: "beta.acheteur@example.com",
    });
    const betaSeller = createKycUser(harness.client, {
      name: "Vendeur Beta Unique",
      email: "beta.vendeur@example.com",
    });

    const alpha = createOrder(harness.client, {
      listing: addListing(alphaSeller, { title: "Titre Alpha Unique" }),
      buyer: alphaBuyer,
      status: "FUNDED",
      now: 1_700_000_001_000,
      createdAt: 1_700_000_001_000,
      shipByAt: futureShipByAt(),
    });
    const beta = createOrder(harness.client, {
      listing: addListing(betaSeller, { title: "Titre Beta Unique" }),
      buyer: betaBuyer,
      status: "SHIPPED",
      now: 1_700_000_002_000,
      createdAt: 1_700_000_002_000,
    });

    const funded = await listAdminOrders(adminSession, { status: "funded" });
    expect(ids(funded)).toEqual([alpha.id]);
    expect(funded.total).toBe(1);

    const shipped = await listAdminOrders(adminSession, { status: "shipped" });
    expect(ids(shipped)).toEqual([beta.id]);
    expect(shipped.total).toBe(1);

    const searches: ReadonlyArray<readonly [string, OrderRow]> = [
      ["order id", alpha],
      ["listing title", alpha],
      ["buyer name", alpha],
      ["buyer e-mail", alpha],
      ["seller name", alpha],
      ["seller e-mail", alpha],
      ["order id", beta],
      ["listing title", beta],
      ["buyer name", beta],
      ["buyer e-mail", beta],
      ["seller name", beta],
      ["seller e-mail", beta],
    ];
    const queryFor = (label: string, order: OrderRow): string => {
      switch (label) {
        case "order id":
          return order.id;
        case "listing title":
          return order.id === alpha.id ? "Titre Alpha Unique" : "Titre Beta Unique";
        case "buyer name":
          return order.id === alpha.id ? alphaBuyer.name : betaBuyer.name;
        case "buyer e-mail":
          return order.id === alpha.id ? alphaBuyer.email : betaBuyer.email;
        case "seller name":
          return order.id === alpha.id ? alphaSeller.name : betaSeller.name;
        case "seller e-mail":
          return order.id === alpha.id ? alphaSeller.email : betaSeller.email;
        default:
          throw new Error(`Unknown search label ${label}`);
      }
    };

    for (const [label, expected] of searches) {
      const response = await request(
        harness.app,
        `/api/v1/admin/orders?q=${encodeURIComponent(queryFor(label, expected))}`,
        { cookies: adminSession.cookies },
      );
      expect(response.status, label).toBe(200);
      const page = (await response.json()) as OrderListPage;
      expectListShape(page);
      const expectedId = expected.id;
      const otherId = expectedId === alpha.id ? beta.id : alpha.id;
      expect(page.total, label).toBe(1);
      expect(ids(page), label).toEqual([expectedId]);
      expect(JSON.stringify(page), label).not.toContain(otherId);
    }
  });

  it("rejects invalid admin pagination", async () => {
    const limitTooHigh = await request(harness.app, "/api/v1/admin/orders?limit=51", {
      cookies: adminSession.cookies,
    });
    await expectError(limitTooHigh, 422, "VALIDATION_ERROR");

    const pageZero = await request(harness.app, "/api/v1/admin/orders?page=0", {
      cookies: adminSession.cookies,
    });
    await expectError(pageZero, 422, "VALIDATION_ERROR");
  });
});
