import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  getBalances,
  HOUR_MS,
  type ListingRow,
  ORDER_DETAIL_KEYS,
  ORDER_TIMELINE_EVENT_KEYS,
  type OrderDetail,
  type OrderRow,
  type OrderStatus,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
  unwrapOrderDetail,
} from "../helpers/index.js";
import { PLATFORM_AM_ESCROW, postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M6-02 ship, confirm, and auto-confirm contract (manager-defined, PLAN.md §5.5,
// §5.7, §6.4; docs/API.md §8):
// - POST /orders/:id/ship is the seller's FUNDED order before ship_by_at. Both body
//   fields are trimmed, carrier is 1-80 and tracking number is 1-120. Shipping sets
//   SHIPPED, shipped_at = now, and auto_confirm_at = shipped_at + 14 days, writes
//   ORDER_SHIPPED (actor seller), and returns the full { data: { order } } detail.
//   Invalid bodies -> 422, wrong state or a missed deadline -> 409. Shipping never
//   moves money.
// - POST /orders/:id/confirm-delivery is the buyer's SHIPPED order. It sets DELIVERED,
//   delivered_at = now, and dispute_window_ends_at = delivered_at + 7 days, writes
//   ORDER_DELIVERED (actor buyer), and returns the full detail. Any other status ->
//   409. Confirmation never moves money.
// - The request-start sweep auto-confirms every SHIPPED order whose auto_confirm_at
//   has passed: DELIVERED, delivered_at = auto_confirm_at, dispute window =
//   auto_confirm_at + 7 days, ORDER_AUTO_CONFIRMED with a null actor at sweep time,
//   no ledger movement, and idempotent across repeated sweeps.
// - Timeline events are oldest first and exact: ORDER_FUNDED, ORDER_SHIPPED,
//   ORDER_DELIVERED for the manual path; ORDER_FUNDED, ORDER_SHIPPED,
//   ORDER_AUTO_CONFIRMED for the auto path.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Successful ship/confirm paths and the ORDER_FUNDED
// events are created through the real M5/M6-01 routes. Factory orders are read-only
// preconditions only for forbidden transitions and sweep timing. No domain, service,
// or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const AUTO_CONFIRM_AFTER_MS = 14 * DAY_MS;
const DISPUTE_WINDOW_MS = 7 * DAY_MS;

const FUNDED_FORBIDDEN_STATUSES: readonly OrderStatus[] = [
  "SHIPPED",
  "DELIVERED",
  "DISPUTED",
  "REFUNDED",
  "COMPLETED",
  "SPLIT",
  "CANCELLED",
];

const SHIPPED_FORBIDDEN_STATUSES: readonly OrderStatus[] = [
  "FUNDED",
  "DELIVERED",
  "DISPUTED",
  "REFUNDED",
  "COMPLETED",
  "SPLIT",
  "CANCELLED",
];

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type PostOptions = {
  key?: string | null;
  json?: unknown;
};

type ExpectedTimelineEvent = {
  type: string;
  at: number;
  actorId: string | null;
};

const BUY_NOW_SHIPPING_BODY = { carrier: "Amana", tracking_number: "TRK-2026-0001" };

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "order-fulfillment-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-fulfillment-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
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

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
    durationDays: 30,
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

function orderAuditEvents(orderId: string): Array<typeof auditLog.$inferSelect> {
  return harness.client.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "ORDER"), eq(auditLog.entityId, orderId)))
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
    .all();
}

function ledgerSnapshot(): {
  transactions: number;
  entries: number;
  buyer: ReturnType<typeof getBalances>;
  seller: ReturnType<typeof getBalances>;
  platformEscrow: number;
} {
  return {
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    buyer: getBalances(harness.client, buyer.id),
    seller: getBalances(harness.client, seller.id),
    platformEscrow: createLedgerService(harness.client).getBalance(PLATFORM_AM_ESCROW),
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

async function buyNowOrder(): Promise<{
  orderId: string;
  fundedAt: number;
  shipByAt: number;
  totalAm: number;
}> {
  const listing = addListing({ title: "Vélo achat immédiat fulfillment" });
  const fundedAt = harness.clock.now();
  const response = await request(harness.app, `/api/v1/listings/${listing.id}/buy-now`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as {
    data: { order: { id: string; ship_by_at: number; total_am: number } };
  };
  return {
    orderId: body.data.order.id,
    fundedAt,
    shipByAt: body.data.order.ship_by_at,
    totalAm: body.data.order.total_am,
  };
}

async function shipOrder(
  orderId: string,
  options: PostOptions = {},
  session: AuthSessionCookies = sellerSession,
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  return request(harness.app, `/api/v1/orders/${orderId}/ship`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: key === null ? {} : { "Idempotency-Key": key },
    ...(options.json === undefined ? {} : { json: options.json }),
  });
}

async function confirmDelivery(
  orderId: string,
  options: PostOptions = {},
  session: AuthSessionCookies = buyerSession,
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  return request(harness.app, `/api/v1/orders/${orderId}/confirm-delivery`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: key === null ? {} : { "Idempotency-Key": key },
    ...(options.json === undefined ? {} : { json: options.json }),
  });
}

async function getOrderDetail(session: AuthSessionCookies, orderId: string): Promise<OrderDetail> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return unwrapOrderDetail(await response.json());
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

function expectTimeline(detail: OrderDetail, expected: readonly ExpectedTimelineEvent[]): void {
  expect(detail.timeline).toHaveLength(expected.length);
  expected.forEach((item, index) => {
    const event = detail.timeline[index];
    if (event === undefined) {
      throw new Error(`expected timeline event ${index} (${item.type})`);
    }
    expect(Object.keys(event).sort()).toEqual(ORDER_TIMELINE_EVENT_KEYS);
    expect(event.type).toBe(item.type);
    expect(event.at).toBe(item.at);
    expect(event.actor_id).toBe(item.actorId);
    expect(event.metadata).not.toBeNull();
    expect(typeof event.metadata).toBe("object");
    expect(Array.isArray(event.metadata)).toBe(false);
  });
}

function createPreconditionOrder(status: OrderStatus): OrderRow {
  const now = harness.clock.now();
  const listing = addListing({ title: `Commande précondition ${status}` });
  return createOrder(harness.client, {
    listing,
    buyer,
    status,
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
    ...(status === "SHIPPED"
      ? {
          shippedAt: now - HOUR_MS,
          autoConfirmAt: now + AUTO_CONFIRM_AFTER_MS,
        }
      : {}),
    ...(status === "DELIVERED" || status === "DISPUTED"
      ? {
          shippedAt: now - 2 * DAY_MS,
          deliveredAt: now - DAY_MS,
          autoConfirmAt: now + 12 * DAY_MS,
          disputeWindowEndsAt: now + 6 * DAY_MS,
        }
      : {}),
  });
}

describe("shipping a FUNDED order", () => {
  it("sets the exact SHIPPED fields, timeline, full detail, and moves no money", async () => {
    const { orderId, fundedAt, totalAm } = await buyNowOrder();
    const before = ledgerSnapshot();
    const shippedAt = fundedAt + 2 * HOUR_MS;
    harness.setRealNow(shippedAt);

    const response = await shipOrder(orderId, {
      json: { carrier: "  Amana  ", tracking_number: "  TRK-2026-0042  " },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown;
    const detail = unwrapOrderDetail(body);

    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: orderId,
      status: "shipped",
      carrier: "Amana",
      tracking_number: "TRK-2026-0042",
      shipped_at: shippedAt,
      delivered_at: null,
      auto_confirm_at: shippedAt + AUTO_CONFIRM_AFTER_MS,
      dispute_window_ends_at: null,
      escrow_am: totalAm,
      completed_at: null,
      cancelled_at: null,
      cancel_reason: null,
    });

    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: shippedAt, actorId: seller.id },
    ]);

    const stored = readOrder(orderId);
    expect(stored).toMatchObject({
      status: "SHIPPED",
      carrier: "Amana",
      trackingNumber: "TRK-2026-0042",
      shippedAt,
      autoConfirmAt: shippedAt + AUTO_CONFIRM_AFTER_MS,
      deliveredAt: null,
      disputeWindowEndsAt: null,
    });
    expect(ledgerSnapshot()).toEqual(before);

    const buyerDetail = await getOrderDetail(buyerSession, orderId);
    expect(buyerDetail).toEqual(detail);
    const sellerDetail = await getOrderDetail(sellerSession, orderId);
    expect(sellerDetail).toEqual(detail);
  });

  it("allows shipping exactly 1 ms before the ship-by deadline", async () => {
    const { orderId, shipByAt } = await buyNowOrder();
    harness.setRealNow(shipByAt - 1);

    const response = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    expect(response.status).toBe(200);
    const detail = unwrapOrderDetail(await response.json());

    expect(detail).toMatchObject({
      status: "shipped",
      carrier: "Amana",
      tracking_number: "TRK-2026-0001",
      shipped_at: shipByAt - 1,
      auto_confirm_at: shipByAt - 1 + AUTO_CONFIRM_AFTER_MS,
    });
    expect(readOrder(orderId).status).toBe("SHIPPED");
  });

  it.each([0, 1, HOUR_MS])(
    "rejects shipping at or after the ship-by deadline (%i ms past) without shipping",
    async (offset) => {
      const { orderId, shipByAt } = await buyNowOrder();
      harness.setRealNow(shipByAt + offset);

      const response = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
      await expectError(response, 409, "CONFLICT");

      const stored = readOrder(orderId);
      expect(stored.status).not.toBe("SHIPPED");
      expect(stored.carrier).toBeNull();
      expect(stored.trackingNumber).toBeNull();
      expect(stored.shippedAt).toBeNull();
      expect(stored.deliveredAt).toBeNull();
      expect(stored.autoConfirmAt).toBeNull();
      expect(orderAuditEvents(orderId).filter((event) => event.action === "ORDER_SHIPPED")).toEqual(
        [],
      );
    },
  );

  it.each(FUNDED_FORBIDDEN_STATUSES)(
    "rejects shipping a %s order with 409 and no side effects",
    async (status) => {
      const order = createPreconditionOrder(status);
      const before = {
        order: readOrder(order.id),
        audit: orderAuditEvents(order.id).length,
        ledger: ledgerSnapshot(),
      };

      const response = await shipOrder(order.id, { json: BUY_NOW_SHIPPING_BODY });
      await expectError(response, 409, "CONFLICT");

      expect(readOrder(order.id)).toEqual(before.order);
      expect(orderAuditEvents(order.id)).toHaveLength(before.audit);
      expect(ledgerSnapshot()).toEqual(before.ledger);
    },
  );

  it("rejects missing, blank, overlong, and non-string carrier or tracking with 422", async () => {
    const { orderId } = await buyNowOrder();
    const before = {
      order: readOrder(orderId),
      audit: orderAuditEvents(orderId).length,
      idempotency: countRows(harness.client, "idempotency_keys"),
      ledger: ledgerSnapshot(),
    };

    const invalidBodies: unknown[] = [
      {},
      { carrier: "Amana" },
      { tracking_number: "TRK-2026-0001" },
      { carrier: "   ", tracking_number: "TRK-2026-0001" },
      { carrier: "Amana", tracking_number: "   " },
      { carrier: "a".repeat(81), tracking_number: "TRK-2026-0001" },
      { carrier: "Amana", tracking_number: "t".repeat(121) },
      { carrier: 42, tracking_number: "TRK-2026-0001" },
      { carrier: "Amana", tracking_number: 42 },
    ];

    for (const json of invalidBodies) {
      await expectError(await shipOrder(orderId, { json }), 422, "VALIDATION_ERROR");
    }

    expect(readOrder(orderId)).toEqual(before.order);
    expect(orderAuditEvents(orderId)).toHaveLength(before.audit);
    expect(countRows(harness.client, "idempotency_keys")).toBe(before.idempotency);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });

  it("replays an identical ship request without a second audit event or state change", async () => {
    const { orderId, fundedAt } = await buyNowOrder();
    const shippedAt = fundedAt + HOUR_MS;
    harness.setRealNow(shippedAt);
    const key = harness.crypto.randomUuid();
    const json = { carrier: "Amana", tracking_number: "TRK-REPLAY-1" };

    const first = await shipOrder(orderId, { key, json });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as unknown;
    const firstDetail = unwrapOrderDetail(firstBody);
    const stored = readOrder(orderId);
    const auditEntries = orderAuditEvents(orderId).length;
    const ledger = ledgerSnapshot();

    harness.advanceClockMs(HOUR_MS);

    const replay = await shipOrder(orderId, { key, json });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapOrderDetail(replayBody)).toEqual(firstDetail);

    expect(readOrder(orderId)).toEqual(stored);
    expect(orderAuditEvents(orderId)).toHaveLength(auditEntries);
    expect(
      orderAuditEvents(orderId).filter((event) => event.action === "ORDER_SHIPPED"),
    ).toHaveLength(1);
    expect(ledgerSnapshot()).toEqual(ledger);
  });

  it("rejects a second ship with a fresh key and writes no second audit event", async () => {
    const { orderId, fundedAt } = await buyNowOrder();
    harness.setRealNow(fundedAt + HOUR_MS);
    const first = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    expect(first.status).toBe(200);
    const stored = readOrder(orderId);
    const auditEntries = orderAuditEvents(orderId).length;

    const second = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    await expectError(second, 409, "CONFLICT");

    expect(readOrder(orderId)).toEqual(stored);
    expect(orderAuditEvents(orderId)).toHaveLength(auditEntries);
  });
});

describe("confirming delivery of a SHIPPED order", () => {
  it("sets the exact DELIVERED fields, timeline, full detail, and moves no money", async () => {
    const { orderId, fundedAt, totalAm } = await buyNowOrder();
    const shippedAt = fundedAt + 2 * HOUR_MS;
    harness.setRealNow(shippedAt);
    const shippedResponse = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    expect(shippedResponse.status).toBe(200);
    const shippedDetail = unwrapOrderDetail(await shippedResponse.json());
    const autoConfirmAt = shippedDetail.auto_confirm_at;
    if (autoConfirmAt === null) {
      throw new Error("expected auto_confirm_at after shipping");
    }

    const before = ledgerSnapshot();
    const deliveredAt = shippedAt + 3 * HOUR_MS;
    harness.setRealNow(deliveredAt);

    const response = await confirmDelivery(orderId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown;
    const detail = unwrapOrderDetail(body);

    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: orderId,
      status: "delivered",
      carrier: "Amana",
      tracking_number: "TRK-2026-0001",
      shipped_at: shippedAt,
      delivered_at: deliveredAt,
      auto_confirm_at: autoConfirmAt,
      dispute_window_ends_at: deliveredAt + DISPUTE_WINDOW_MS,
      escrow_am: totalAm,
      completed_at: null,
      cancelled_at: null,
      cancel_reason: null,
    });

    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: deliveredAt, actorId: buyer.id },
    ]);

    const stored = readOrder(orderId);
    expect(stored).toMatchObject({
      status: "DELIVERED",
      deliveredAt,
      disputeWindowEndsAt: deliveredAt + DISPUTE_WINDOW_MS,
      shippedAt,
      autoConfirmAt,
    });
    expect(ledgerSnapshot()).toEqual(before);

    const buyerDetail = await getOrderDetail(buyerSession, orderId);
    expect(buyerDetail).toEqual(detail);
    const sellerDetail = await getOrderDetail(sellerSession, orderId);
    expect(sellerDetail).toEqual(detail);
  });

  it.each(SHIPPED_FORBIDDEN_STATUSES)(
    "rejects confirming a %s order with 409 and no side effects",
    async (status) => {
      const order = createPreconditionOrder(status);
      const before = {
        order: readOrder(order.id),
        audit: orderAuditEvents(order.id).length,
        ledger: ledgerSnapshot(),
      };

      const response = await confirmDelivery(order.id);
      await expectError(response, 409, "CONFLICT");

      expect(readOrder(order.id)).toEqual(before.order);
      expect(orderAuditEvents(order.id)).toHaveLength(before.audit);
      expect(ledgerSnapshot()).toEqual(before.ledger);
    },
  );

  it("replays an identical confirm request without a second audit event or state change", async () => {
    const { orderId, fundedAt } = await buyNowOrder();
    const shippedAt = fundedAt + HOUR_MS;
    harness.setRealNow(shippedAt);
    const shipped = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    expect(shipped.status).toBe(200);

    const deliveredAt = shippedAt + HOUR_MS;
    harness.setRealNow(deliveredAt);
    const key = harness.crypto.randomUuid();
    const first = await confirmDelivery(orderId, { key });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as unknown;
    const firstDetail = unwrapOrderDetail(firstBody);
    const stored = readOrder(orderId);
    const auditEntries = orderAuditEvents(orderId).length;
    const ledger = ledgerSnapshot();

    harness.advanceClockMs(HOUR_MS);

    const replay = await confirmDelivery(orderId, { key });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapOrderDetail(replayBody)).toEqual(firstDetail);

    expect(readOrder(orderId)).toEqual(stored);
    expect(orderAuditEvents(orderId)).toHaveLength(auditEntries);
    expect(
      orderAuditEvents(orderId).filter((event) => event.action === "ORDER_DELIVERED"),
    ).toHaveLength(1);
    expect(ledgerSnapshot()).toEqual(ledger);

    const second = await confirmDelivery(orderId);
    await expectError(second, 409, "CONFLICT");
    expect(readOrder(orderId)).toEqual(stored);
    expect(orderAuditEvents(orderId)).toHaveLength(auditEntries);
  });
});

describe("auto-confirm sweep", () => {
  function createShippedOrder(autoConfirmAt: number): OrderRow {
    const now = harness.clock.now();
    const listing = addListing({ title: "Commande expédiée auto-confirmation" });
    return createOrder(harness.client, {
      listing,
      buyer,
      status: "SHIPPED",
      now,
      createdAt: now,
      shipByAt: now + 3 * DAY_MS,
      shippedAt: now - HOUR_MS,
      autoConfirmAt,
    });
  }

  it("auto-confirms at exactly auto_confirm_at and is idempotent across sweeps", async () => {
    const shippedAt = harness.clock.now();
    const autoConfirmAt = shippedAt + AUTO_CONFIRM_AFTER_MS;
    const order = createShippedOrder(autoConfirmAt);
    const before = ledgerSnapshot();

    harness.setRealNow(autoConfirmAt - 1);
    const buyerBeforeDeadline = createAuthSession(harness, buyer);
    const early = await getOrderDetail(buyerBeforeDeadline, order.id);
    expect(early).toMatchObject({
      status: "shipped",
      shipped_at: shippedAt - HOUR_MS,
      delivered_at: null,
      auto_confirm_at: autoConfirmAt,
      dispute_window_ends_at: null,
      escrow_am: order.totalAm,
    });
    expect(
      orderAuditEvents(order.id).filter((event) => event.action === "ORDER_AUTO_CONFIRMED"),
    ).toEqual([]);
    expect(readOrder(order.id).status).toBe("SHIPPED");
    expect(ledgerSnapshot()).toEqual(before);

    harness.setRealNow(autoConfirmAt);
    const buyerAtDeadline = createAuthSession(harness, buyer);
    const detail = await getOrderDetail(buyerAtDeadline, order.id);

    expect(detail).toMatchObject({
      status: "delivered",
      shipped_at: shippedAt - HOUR_MS,
      delivered_at: autoConfirmAt,
      auto_confirm_at: autoConfirmAt,
      dispute_window_ends_at: autoConfirmAt + DISPUTE_WINDOW_MS,
      escrow_am: order.totalAm,
    });
    expectTimeline(detail, [{ type: "ORDER_AUTO_CONFIRMED", at: autoConfirmAt, actorId: null }]);

    const stored = readOrder(order.id);
    expect(stored).toMatchObject({
      status: "DELIVERED",
      deliveredAt: autoConfirmAt,
      disputeWindowEndsAt: autoConfirmAt + DISPUTE_WINDOW_MS,
      autoConfirmAt,
    });
    expect(ledgerSnapshot()).toEqual(before);

    const second = await getOrderDetail(buyerAtDeadline, order.id);
    expect(second).toEqual(detail);
    expect(orderAuditEvents(order.id)).toHaveLength(1);
    expect(ledgerSnapshot()).toEqual(before);
  });

  it("auto-confirms a late order at sweep time using auto_confirm_at for delivery", async () => {
    const base = harness.clock.now();
    const autoConfirmAt = base + AUTO_CONFIRM_AFTER_MS;
    const order = createShippedOrder(autoConfirmAt);
    const before = ledgerSnapshot();
    const sweepAt = autoConfirmAt + 2 * DAY_MS;
    harness.setRealNow(sweepAt);
    const buyerAtSweep = createAuthSession(harness, buyer);

    const detail = await getOrderDetail(buyerAtSweep, order.id);

    expect(detail).toMatchObject({
      status: "delivered",
      delivered_at: autoConfirmAt,
      auto_confirm_at: autoConfirmAt,
      dispute_window_ends_at: autoConfirmAt + DISPUTE_WINDOW_MS,
      escrow_am: order.totalAm,
    });
    expectTimeline(detail, [{ type: "ORDER_AUTO_CONFIRMED", at: sweepAt, actorId: null }]);
    expect(readOrder(order.id)).toMatchObject({
      status: "DELIVERED",
      deliveredAt: autoConfirmAt,
      disputeWindowEndsAt: autoConfirmAt + DISPUTE_WINDOW_MS,
    });
    expect(ledgerSnapshot()).toEqual(before);
  });

  it("does not auto-confirm a manually delivered order", async () => {
    const base = harness.clock.now();
    const autoConfirmAt = base + AUTO_CONFIRM_AFTER_MS;
    const order = createShippedOrder(autoConfirmAt);

    // Confirm inside the dispute window but after a late delivery so the window is
    // still open when the auto-confirm deadline passes; a later M6-04 release sweep
    // therefore cannot turn the order COMPLETED in this test.
    const deliveredAt = base + 8 * DAY_MS;
    harness.setRealNow(deliveredAt);
    const buyerAtDelivery = createAuthSession(harness, buyer);
    const confirmed = await confirmDelivery(order.id, {}, buyerAtDelivery);
    expect(confirmed.status).toBe(200);
    const confirmedDetail = unwrapOrderDetail(await confirmed.json());
    expect(confirmedDetail).toMatchObject({
      status: "delivered",
      delivered_at: deliveredAt,
      dispute_window_ends_at: deliveredAt + DISPUTE_WINDOW_MS,
    });

    harness.setRealNow(autoConfirmAt);
    const detail = await getOrderDetail(buyerAtDelivery, order.id);

    expect(detail).toMatchObject({
      status: "delivered",
      delivered_at: deliveredAt,
      dispute_window_ends_at: deliveredAt + DISPUTE_WINDOW_MS,
      auto_confirm_at: autoConfirmAt,
    });
    expect(
      orderAuditEvents(order.id).filter((event) => event.action === "ORDER_AUTO_CONFIRMED"),
    ).toEqual([]);
    expect(
      orderAuditEvents(order.id).filter((event) => event.action === "ORDER_DELIVERED"),
    ).toHaveLength(1);
  });

  it("auto-confirms only SHIPPED orders whose deadline has passed", async () => {
    const now = harness.clock.now();
    const shippedListing = addListing({ title: "Commande expédiée en retard" });
    const shippedOrder = createOrder(harness.client, {
      listing: shippedListing,
      buyer,
      status: "SHIPPED",
      now,
      createdAt: now,
      shipByAt: now + 3 * DAY_MS,
      shippedAt: now - 2 * DAY_MS,
      autoConfirmAt: now - DAY_MS,
    });
    const fundedListing = addListing({ title: "Commande financée non expédiée" });
    const fundedOrder = createOrder(harness.client, {
      listing: fundedListing,
      buyer,
      status: "FUNDED",
      now,
      createdAt: now,
      shipByAt: now + 3 * DAY_MS,
      autoConfirmAt: now - DAY_MS,
    });
    const before = ledgerSnapshot();

    const shippedDetail = await getOrderDetail(buyerSession, shippedOrder.id);
    expect(shippedDetail).toMatchObject({
      status: "delivered",
      delivered_at: now - DAY_MS,
      dispute_window_ends_at: now + 6 * DAY_MS,
      escrow_am: shippedOrder.totalAm,
    });
    expect(
      orderAuditEvents(shippedOrder.id).filter((event) => event.action === "ORDER_AUTO_CONFIRMED"),
    ).toHaveLength(1);

    const fundedDetail = await getOrderDetail(buyerSession, fundedOrder.id);
    expect(fundedDetail).toMatchObject({
      status: "funded",
      shipped_at: null,
      delivered_at: null,
      auto_confirm_at: now - DAY_MS,
      dispute_window_ends_at: null,
    });
    expect(readOrder(fundedOrder.id).status).toBe("FUNDED");
    expect(
      orderAuditEvents(fundedOrder.id).filter((event) => event.action === "ORDER_AUTO_CONFIRMED"),
    ).toEqual([]);
    expect(ledgerSnapshot()).toEqual(before);
  });
});

describe("fulfillment timeline", () => {
  it("orders the auto-confirm path as ORDER_FUNDED, ORDER_SHIPPED, ORDER_AUTO_CONFIRMED", async () => {
    const { orderId, fundedAt, totalAm } = await buyNowOrder();
    const shippedAt = fundedAt + 2 * HOUR_MS;
    harness.setRealNow(shippedAt);
    const shipped = await shipOrder(orderId, { json: BUY_NOW_SHIPPING_BODY });
    expect(shipped.status).toBe(200);
    const shippedDetail = unwrapOrderDetail(await shipped.json());
    const autoConfirmAt = shippedDetail.auto_confirm_at;
    if (autoConfirmAt === null) {
      throw new Error("expected auto_confirm_at after shipping");
    }

    const sweepAt = autoConfirmAt + DAY_MS;
    harness.setRealNow(sweepAt);
    const buyerAtSweep = createAuthSession(harness, buyer);
    const detail = await getOrderDetail(buyerAtSweep, orderId);

    expect(detail).toMatchObject({
      status: "delivered",
      delivered_at: autoConfirmAt,
      dispute_window_ends_at: autoConfirmAt + DISPUTE_WINDOW_MS,
      escrow_am: totalAm,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: shippedAt, actorId: seller.id },
      { type: "ORDER_AUTO_CONFIRMED", at: sweepAt, actorId: null },
    ]);
  });
});
