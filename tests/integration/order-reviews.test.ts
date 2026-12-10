import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, orders, reviews } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  HOUR_MS,
  type ListingRow,
  ORDER_TIMELINE_EVENT_KEYS,
  type OrderDetail,
  type OrderRow,
  type OrderStatus,
  REVIEW_KEYS,
  type Review,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
  unwrapOrderDetail,
  unwrapReview,
} from "../helpers/index.js";
import { postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M6-06 review contract (manager-pinned, PLAN.md §5.6, §6.6, D-19; docs/API.md §8
// order detail and `POST /api/v1/orders/:id/review`):
// - Only the order's buyer reviews, only once, only on COMPLETED or SPLIT.
//   FUNDED/SHIPPED/DELIVERED/DISPUTED/REFUNDED/CANCELLED -> 409 CONFLICT.
// - `rating` is an integer 1-5. `comment` is optional: omit/null -> null, trimmed,
//   whitespace-only -> null, maximum 500 after trimming. Invalid input -> 422.
// - A successful review returns 201 `{ data: { review } }` with exactly
//   {id, rating, comment, created_at}, stores buyer_id/seller_id/order_id, writes a
//   REVIEW_RECEIVED audit on the ORDER (actor buyer, metadata {rating}), appears on
//   the order detail, and updates the seller's derived rating/review count.
// - A duplicate review -> 409. Same key + same payload replays the stored response
//   without a second row or audit. Notifications are M7-01 and out of scope.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions,
// and the injected clock. The primary COMPLETED order is produced by the real Buy Now
// -> ship -> confirm-delivery -> dispute-window sweep flow; factory orders are
// preconditions for status, validation, and aggregate cases. Reviews are always
// submitted through HTTP. No domain, service, or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const BUYER_FUNDS = 500_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type CompletedViaApi = {
  orderId: string;
  listing: ListingRow;
  completedAt: number;
};

type SellerProfileBody = {
  data: {
    id: string;
    name: string;
    rating: number | null;
    review_count: number;
  };
};

type ListingDetailBody = {
  data: {
    seller: {
      id: string;
      name: string;
      rating: number | null;
      review_count: number;
      member_since: number;
    };
  };
};

type PostReviewOptions = {
  key?: string | null;
  json?: unknown;
  session?: AuthSessionCookies;
};

type StateSnapshot = {
  order: OrderRow;
  reviews: Array<typeof reviews.$inferSelect>;
  audit: number;
  idempotency: number;
};

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "order-reviews-seller@example.com",
  });
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-reviews-buyer@example.com",
  });
  fundAm(buyer, BUYER_FUNDS);
});

afterEach(() => {
  harness.cleanup();
});

function fundAm(user: UserRow, availableAm: number): void {
  if (!Number.isSafeInteger(availableAm) || availableAm <= 0) {
    throw new RangeError("availableAm must be a positive safe integer");
  }
  postWelcomeBonus(harness.client, user.id, availableAm + AM);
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
    durationDays: 30,
    now: harness.clock.now(),
    ...overrides,
  });
}

function readOrder(id: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected order ${id} to exist`);
  }
  return row;
}

function reviewsFor(orderId: string): Array<typeof reviews.$inferSelect> {
  return harness.client.db
    .select()
    .from(reviews)
    .where(eq(reviews.orderId, orderId))
    .orderBy(asc(reviews.createdAt), asc(reviews.id))
    .all();
}

function orderAuditEvents(orderId: string): Array<typeof auditLog.$inferSelect> {
  return harness.client.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "ORDER"), eq(auditLog.entityId, orderId)))
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
    .all();
}

function stateSnapshot(orderId: string): StateSnapshot {
  return {
    order: readOrder(orderId),
    reviews: reviewsFor(orderId),
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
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

async function postReview(orderId: string, options: PostReviewOptions = {}): Promise<Response> {
  const session = options.session ?? createAuthSession(harness, buyer);
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/orders/${orderId}/review`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers,
    json: options.json === undefined ? { rating: 5 } : options.json,
  });
}

async function reviewOrder(orderId: string, json: unknown): Promise<Review> {
  const response = await postReview(orderId, { json });
  expect(response.status).toBe(201);
  const review = unwrapReview(await response.json());
  expect(Object.keys(review).sort()).toEqual(REVIEW_KEYS);
  return review;
}

function preconditionOrder(status: OrderStatus, title: string): OrderRow {
  const now = harness.clock.now();
  return createOrder(harness.client, {
    listing: addListing({ title }),
    buyer,
    status,
    now,
    createdAt: now - DAY_MS,
    shipByAt: now + 3 * DAY_MS,
    ...(status === "SHIPPED"
      ? { shippedAt: now - 2 * HOUR_MS, autoConfirmAt: now + 14 * DAY_MS }
      : {}),
    ...(status === "DELIVERED" || status === "DISPUTED"
      ? {
          shippedAt: now - 2 * DAY_MS,
          deliveredAt: now - DAY_MS,
          autoConfirmAt: now + 12 * DAY_MS,
          disputeWindowEndsAt: now + 6 * DAY_MS,
        }
      : {}),
    ...(status === "COMPLETED" || status === "SPLIT" ? { completedAt: now - HOUR_MS } : {}),
    ...(status === "CANCELLED"
      ? { cancelledAt: now - HOUR_MS, cancelReason: "BUYER_CANCELLED" }
      : {}),
  });
}

async function completedOrderViaApi(title: string): Promise<CompletedViaApi> {
  const listing = addListing({ title });
  const fundedAt = harness.clock.now();
  const fundingSession = createAuthSession(harness, buyer);
  const funded = await request(harness.app, `/api/v1/listings/${listing.id}/buy-now`, {
    method: "POST",
    cookies: fundingSession.cookies,
    csrf: fundingSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(funded.status).toBe(201);
  const fundedBody = (await funded.json()) as { data: { order: { id: string } } };
  const orderId = fundedBody.data.order.id;

  const shippedAt = fundedAt + HOUR_MS;
  harness.setRealNow(shippedAt);
  const shippingSession = createAuthSession(harness, seller);
  const shipped = await request(harness.app, `/api/v1/orders/${orderId}/ship`, {
    method: "POST",
    cookies: shippingSession.cookies,
    csrf: shippingSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { carrier: "Amana", tracking_number: `TRK-${orderId}` },
  });
  expect(shipped.status).toBe(200);

  const deliveredAt = shippedAt + HOUR_MS;
  harness.setRealNow(deliveredAt);
  const deliverySession = createAuthSession(harness, buyer);
  const confirmed = await request(harness.app, `/api/v1/orders/${orderId}/confirm-delivery`, {
    method: "POST",
    cookies: deliverySession.cookies,
    csrf: deliverySession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(confirmed.status).toBe(200);
  const delivered = unwrapOrderDetail(await confirmed.json());
  if (delivered.dispute_window_ends_at === null) {
    throw new Error("expected dispute_window_ends_at after delivery");
  }

  harness.setRealNow(delivered.dispute_window_ends_at);
  const completionSession = createAuthSession(harness, buyer);
  const completed = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: completionSession.cookies,
  });
  expect(completed.status).toBe(200);
  const detail = unwrapOrderDetail(await completed.json());
  expect(detail.status).toBe("completed");
  if (detail.completed_at === null) {
    throw new Error("expected completed_at after the escrow-release sweep");
  }

  return { orderId, listing, completedAt: detail.completed_at };
}

async function getOrderDetail(orderId: string, session: AuthSessionCookies): Promise<OrderDetail> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return unwrapOrderDetail(await response.json());
}

async function getSellerProfile(sellerId: string): Promise<SellerProfileBody["data"]> {
  const response = await request(harness.app, `/api/v1/sellers/${sellerId}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as SellerProfileBody;
  return body.data;
}

describe("review creation", () => {
  it("reviews a COMPLETED order and updates the seller average across two reviews", async () => {
    const completed = await completedOrderViaApi("Vélo avis principal");
    const reviewAt = completed.completedAt + HOUR_MS;
    harness.setRealNow(reviewAt);

    const review = await reviewOrder(completed.orderId, {
      rating: 4,
      comment: "  Excellente transaction.  ",
    });
    expect(review).toMatchObject({
      rating: 4,
      comment: "Excellente transaction.",
      created_at: reviewAt,
    });
    expect(review.id).toMatch(UUID_RE);

    const rows = reviewsFor(completed.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: review.id,
      orderId: completed.orderId,
      buyerId: buyer.id,
      sellerId: seller.id,
      rating: 4,
      comment: "Excellente transaction.",
      createdAt: reviewAt,
    });

    const reviewEvents = orderAuditEvents(completed.orderId).filter(
      (event) => event.action === "REVIEW_RECEIVED",
    );
    expect(reviewEvents).toHaveLength(1);
    expect(reviewEvents[0]).toMatchObject({
      actorId: buyer.id,
      entityType: "ORDER",
      entityId: completed.orderId,
      metadataJson: JSON.stringify({ rating: 4 }),
      createdAt: reviewAt,
    });

    const detail = await getOrderDetail(completed.orderId, createAuthSession(harness, buyer));
    expect(detail.review).toEqual(review);
    expect(detail.status).toBe("completed");
    const lastEvent = detail.timeline.at(-1);
    if (lastEvent === undefined) {
      throw new Error("expected a review timeline event");
    }
    expect(Object.keys(lastEvent).sort()).toEqual(ORDER_TIMELINE_EVENT_KEYS);
    expect(lastEvent).toEqual({
      type: "REVIEW_RECEIVED",
      at: reviewAt,
      actor_id: buyer.id,
      metadata: { rating: 4 },
    });

    const second = preconditionOrder("COMPLETED", "Commande avis secondaire");
    const secondReview = await reviewOrder(second.id, { rating: 5 });
    expect(secondReview).toMatchObject({ rating: 5, comment: null });

    const activeListing = addListing({ title: "Annonce note vendeur" });
    const listingResponse = await request(harness.app, `/api/v1/listings/${activeListing.id}`);
    expect(listingResponse.status).toBe(200);
    const listingBody = (await listingResponse.json()) as ListingDetailBody;
    expect(listingBody.data.seller).toMatchObject({
      id: seller.id,
      name: seller.name,
      rating: 4.5,
      review_count: 2,
    });
  });

  it("allows a review on a SPLIT order", async () => {
    const order = preconditionOrder("SPLIT", "Commande partagée à noter");

    const review = await reviewOrder(order.id, { rating: 5, comment: "Partage équitable." });

    expect(review).toMatchObject({ rating: 5, comment: "Partage équitable." });
    const rows = reviewsFor(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: review.id,
      orderId: order.id,
      buyerId: buyer.id,
      sellerId: seller.id,
      rating: 5,
    });
    expect(readOrder(order.id).status).toBe("SPLIT");
  });

  it.each(["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED", "REFUNDED", "CANCELLED"] as const)(
    "rejects a review on a %s order with 409 CONFLICT and no side effects",
    async (status) => {
      const order = preconditionOrder(status, `Commande ${status} non notable`);
      const before = stateSnapshot(order.id);

      await expectError(await postReview(order.id), 409, "CONFLICT");

      expect(stateSnapshot(order.id)).toEqual(before);
      expect(reviewsFor(order.id)).toEqual([]);
      expect(readOrder(order.id)).toEqual(before.order);
    },
  );
});

describe("duplicate and idempotent reviews", () => {
  it("rejects a duplicate review with 409 and keeps exactly one row", async () => {
    const order = preconditionOrder("COMPLETED", "Commande avis doublon");
    const first = await reviewOrder(order.id, { rating: 4, comment: "Premier avis." });
    const before = stateSnapshot(order.id);

    harness.advanceClockMs(HOUR_MS);
    await expectError(
      await postReview(order.id, { json: { rating: 5, comment: "Deuxième avis." } }),
      409,
      "CONFLICT",
    );

    expect(stateSnapshot(order.id)).toEqual(before);
    expect(reviewsFor(order.id)).toHaveLength(1);
    expect(reviewsFor(order.id)[0]?.id).toBe(first.id);
  });

  it("replays an identical review request with the same key without a second row or audit", async () => {
    const order = preconditionOrder("COMPLETED", "Commande avis rejeu");
    const key = harness.crypto.randomUuid();
    const payload = { rating: 5, comment: "  Vendeur sérieux.  " };
    const first = await postReview(order.id, { key, json: payload });
    expect(first.status).toBe(201);
    const firstText = await first.text();
    const firstReview = unwrapReview(JSON.parse(firstText) as unknown);
    expect(firstReview).toMatchObject({ rating: 5, comment: "Vendeur sérieux." });
    const before = stateSnapshot(order.id);

    harness.advanceClockMs(HOUR_MS);
    const replay = await postReview(order.id, { key, json: payload });
    expect(replay.status).toBe(201);
    expect(await replay.text()).toBe(firstText);
    expect(unwrapReview(JSON.parse(firstText) as unknown)).toEqual(firstReview);

    expect(stateSnapshot(order.id)).toEqual(before);
    expect(reviewsFor(order.id)).toHaveLength(1);
    expect(
      orderAuditEvents(order.id).filter((event) => event.action === "REVIEW_RECEIVED"),
    ).toHaveLength(1);
  });
});

describe("review validation", () => {
  it("rejects invalid ratings and comments with 422 and no side effects", async () => {
    const order = preconditionOrder("COMPLETED", "Commande avis validation");
    const before = stateSnapshot(order.id);

    const invalidBodies: unknown[] = [
      { comment: "Sans note." },
      { rating: 0 },
      { rating: 6 },
      { rating: 1.5 },
      { rating: "5" },
      { rating: 4, comment: "a".repeat(501) },
      { rating: 4, comment: 42 },
    ];

    for (const json of invalidBodies) {
      await expectError(await postReview(order.id, { json }), 422, "VALIDATION_ERROR");
    }

    expect(stateSnapshot(order.id)).toEqual(before);
    expect(reviewsFor(order.id)).toEqual([]);
  });

  it("accepts rating bounds and normalizes the comment", async () => {
    const cases: Array<{
      order: OrderRow;
      body: Record<string, unknown>;
      expected: string | null;
    }> = [];

    const omitted = preconditionOrder("COMPLETED", "Commande avis sans commentaire");
    cases.push({ order: omitted, body: { rating: 1 }, expected: null });

    const explicitNull = preconditionOrder("COMPLETED", "Commande avis commentaire nul");
    cases.push({ order: explicitNull, body: { rating: 5, comment: null }, expected: null });

    const whitespace = preconditionOrder("COMPLETED", "Commande avis espaces");
    cases.push({ order: whitespace, body: { rating: 3, comment: "   " }, expected: null });

    const exact = "a".repeat(500);
    const exactOrder = preconditionOrder("COMPLETED", "Commande avis 500");
    cases.push({ order: exactOrder, body: { rating: 4, comment: exact }, expected: exact });

    const trimmed = preconditionOrder("COMPLETED", "Commande avis espaces autour");
    cases.push({
      order: trimmed,
      body: { rating: 2, comment: "  Très bon vendeur.  " },
      expected: "Très bon vendeur.",
    });

    for (const item of cases) {
      const review = await reviewOrder(item.order.id, item.body);
      expect(review.rating).toBe(item.body.rating);
      expect(review.comment).toBe(item.expected);
      expect(reviewsFor(item.order.id)[0]?.comment).toBe(item.expected);
    }
  });
});

describe("seller review aggregate", () => {
  it("returns null with no reviews, the exact rating with one, and the average with two", async () => {
    const zero = await getSellerProfile(seller.id);
    expect(zero).toMatchObject({ id: seller.id, rating: null, review_count: 0 });

    const firstOrder = preconditionOrder("COMPLETED", "Commande moyenne un");
    await reviewOrder(firstOrder.id, { rating: 4 });
    const one = await getSellerProfile(seller.id);
    expect(one).toMatchObject({ id: seller.id, rating: 4, review_count: 1 });

    const secondOrder = preconditionOrder("COMPLETED", "Commande moyenne deux");
    await reviewOrder(secondOrder.id, { rating: 5 });
    const two = await getSellerProfile(seller.id);
    expect(two).toMatchObject({ id: seller.id, rating: 4.5, review_count: 2 });

    const untrustedOrders = [
      preconditionOrder("REFUNDED", "Remboursée"),
      preconditionOrder("CANCELLED", "Annulée"),
    ];
    // These factory orders mark their listings SOLD, so sold_count legitimately rises.
    // Baseline the profile after them and compare the review aggregate only.
    const beforeRejections = await getSellerProfile(seller.id);
    expect(beforeRejections).toMatchObject({ rating: 4.5, review_count: 2 });

    for (const untrusted of untrustedOrders) {
      const before = stateSnapshot(untrusted.id);
      await expectError(await postReview(untrusted.id), 409, "CONFLICT");
      expect(stateSnapshot(untrusted.id)).toEqual(before);
      expect(reviewsFor(untrusted.id)).toEqual([]);
    }

    const afterRejections = await getSellerProfile(seller.id);
    expect(afterRejections).toEqual(beforeRejections);
  });
});
