import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, ledgerTransactions, listings, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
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
import {
  ledgerLinesForTransaction,
  PLATFORM_AM_ESCROW,
  PLATFORM_AM_REVENUE,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M6-03 cancellation and no-ship contract (manager-defined, PLAN.md §5.5, §5.7,
// §6.4, D-11; docs/API.md §8):
// - Buyer POST /orders/:id/cancel is the buyer's FUNDED order. It refunds total_am
//   from PLATFORM_AM_ESCROW to the buyer's USER_AM_AVAILABLE in exactly one balanced
//   ESCROW_REFUND, keeps the fee, sets CANCELLED with cancelled_at = now and
//   cancel_reason = BUYER_CANCELLED, writes ORDER_CANCELLED (actor buyer), and
//   returns the full { data: { order } } detail. No fee credit is issued.
// - Admin POST /admin/orders/:id/cancel is the same refund for a FUNDED order with a
//   trimmed 1-200 character reason; it sets cancel_reason = reason and writes
//   ORDER_ADMIN_CANCELLED with metadata {reason}. Non-admins are forbidden.
// - The request-start sweep auto-cancels a FUNDED order at now >= ship_by_at with the
//   same refund, cancelled_at = ship_by_at, cancel_reason = SHIP_DEADLINE_MISSED, and
//   ORDER_AUTO_CANCELLED (null actor, at = sweep time). It is idempotent, a late sweep
//   still uses ship_by_at, and it leaves SHIPPED, DELIVERED, and manually cancelled
//   orders untouched.
// - Only FUNDED orders can be cancelled by either route. Every forbidden status
//   returns 409 CONFLICT with no order, ledger, audit, or idempotency change. A fresh
//   second cancel on an already cancelled order is also a conflict with no second
//   refund, while replaying the first key returns the stored 200 body.
// - The fee is kept: platform revenue never changes, and no FEE_CREDIT is posted.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Escrow-backed orders are created through the real
// Buy Now route; factory orders are read-only preconditions for forbidden states and
// sweep timing. No domain, service, or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const BUYER_FUNDS = 60_000;
const ADMIN_REASON = "Article non conforme";

const NON_CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  "SHIPPED",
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

type LedgerSnapshot = {
  transactions: number;
  entries: number;
  buyer: ReturnType<typeof getBalances>;
  seller: ReturnType<typeof getBalances>;
  platformRevenue: number;
  platformEscrow: number;
};

type CancellationSnapshot = {
  order: OrderRow;
  audit: number;
  idempotency: number;
  ledger: LedgerSnapshot;
};

type FundedOrder = {
  orderId: string;
  listingId: string;
  fundedAt: number;
  shipByAt: number;
  totalAm: number;
};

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
    email: "order-cancellation-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-cancellation-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  admin = createAdmin(harness.client, {
    name: "Admin Commandes",
    email: "order-cancellation-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
  fundAm(buyer, BUYER_FUNDS);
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

function ledgerSnapshot(): LedgerSnapshot {
  const ledger = createLedgerService(harness.client);
  return {
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
    buyer: getBalances(harness.client, buyer.id),
    seller: getBalances(harness.client, seller.id),
    platformRevenue: ledger.getBalance(PLATFORM_AM_REVENUE),
    platformEscrow: ledger.getBalance(PLATFORM_AM_ESCROW),
  };
}

function snapshotState(orderId: string): CancellationSnapshot {
  return {
    order: readOrder(orderId),
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    ledger: ledgerSnapshot(),
  };
}

function escrowRefunds(): Array<typeof ledgerTransactions.$inferSelect> {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "ESCROW_REFUND"))
    .all();
}

function feeCreditCount(): number {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "FEE_CREDIT"))
    .all().length;
}

function expectSingleEscrowRefund(buyerId: string, totalAm: number): void {
  const refunds = escrowRefunds();
  expect(refunds).toHaveLength(1);
  const refund = refunds[0];
  if (refund === undefined) {
    throw new Error("expected one ESCROW_REFUND transaction");
  }

  const lines = ledgerLinesForTransaction(harness.client, refund.id).map((line) => ({
    ownerType: line.ownerType,
    ownerId: line.ownerId,
    accountKind: line.accountKind,
    currency: line.currency,
    amount: line.amount,
  }));

  expect(lines).toHaveLength(2);
  expect(lines).toEqual(
    expect.arrayContaining([
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: -totalAm,
      },
      {
        ownerType: "USER",
        ownerId: buyerId,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: totalAm,
      },
    ]),
  );
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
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

async function buyNowOrder(title = "Vélo annulation"): Promise<FundedOrder> {
  const listing = addListing({ title });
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
    listingId: listing.id,
    fundedAt,
    shipByAt: body.data.order.ship_by_at,
    totalAm: body.data.order.total_am,
  };
}

async function cancelBuyer(orderId: string, options: PostOptions = {}): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  return request(harness.app, `/api/v1/orders/${orderId}/cancel`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: key === null ? {} : { "Idempotency-Key": key },
    ...(options.json === undefined ? {} : { json: options.json }),
  });
}

async function cancelAdmin(
  orderId: string,
  options: PostOptions & { reason?: string } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const json =
    options.json === undefined ? { reason: options.reason ?? ADMIN_REASON } : options.json;
  return request(harness.app, `/api/v1/admin/orders/${orderId}/cancel`, {
    method: "POST",
    cookies: adminSession.cookies,
    csrf: adminSession.csrfToken,
    headers: key === null ? {} : { "Idempotency-Key": key },
    json,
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
          autoConfirmAt: now + 14 * DAY_MS,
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

describe("buyer cancellation of a FUNDED order", () => {
  it("refunds the whole escrow in one ESCROW_REFUND and keeps the fee", async () => {
    const funded = await buyNowOrder("Vélo annulation acheteur");
    const before = ledgerSnapshot();
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);

    const response = await cancelBuyer(funded.orderId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown;
    const detail = unwrapOrderDetail(body);

    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: funded.orderId,
      listing_id: funded.listingId,
      buyer_id: buyer.id,
      seller_id: seller.id,
      status: "cancelled",
      total_am: funded.totalAm,
      fee_am: AM,
      cancelled_at: cancelledAt,
      cancel_reason: "BUYER_CANCELLED",
      escrow_am: 0,
      carrier: null,
      tracking_number: null,
      shipped_at: null,
      delivered_at: null,
      auto_confirm_at: null,
      dispute_window_ends_at: null,
      completed_at: null,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: funded.fundedAt, actorId: buyer.id },
      { type: "ORDER_CANCELLED", at: cancelledAt, actorId: buyer.id },
    ]);

    const stored = readOrder(funded.orderId);
    expect(stored).toMatchObject({
      status: "CANCELLED",
      cancelledAt,
      cancelReason: "BUYER_CANCELLED",
    });
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_CANCELLED"),
    ).toHaveLength(1);

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 2);
    expect(getBalances(harness.client, buyer.id)).toEqual({
      ...before.buyer,
      amAvailable: before.buyer.amAvailable + funded.totalAm,
    });
    expect(getBalances(harness.client, seller.id)).toEqual(before.seller);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - funded.totalAm);
    expectSingleEscrowRefund(buyer.id, funded.totalAm);
    expect(feeCreditCount()).toBe(0);

    const listing = harness.client.db
      .select()
      .from(listings)
      .where(eq(listings.id, funded.listingId))
      .get();
    expect(listing?.status).toBe("SOLD");

    const buyerDetail = await getOrderDetail(buyerSession, funded.orderId);
    const sellerDetail = await getOrderDetail(sellerSession, funded.orderId);
    const adminDetail = await getOrderDetail(adminSession, funded.orderId);
    expect(buyerDetail).toEqual(detail);
    expect(sellerDetail).toEqual(detail);
    expect(adminDetail).toEqual(detail);

    const shipResponse = await request(harness.app, `/api/v1/orders/${funded.orderId}/ship`, {
      method: "POST",
      cookies: sellerSession.cookies,
      csrf: sellerSession.csrfToken,
      headers: { "Idempotency-Key": harness.crypto.randomUuid() },
      json: { carrier: "Amana", tracking_number: "TRK-CANCELLED-1" },
    });
    await expectError(shipResponse, 409, "CONFLICT");
    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(orderAuditEvents(funded.orderId)).toHaveLength(2);

    const beforeUnknown = ledgerSnapshot();
    const idempotencyBefore = countRows(harness.client, "idempotency_keys");
    const unknown = harness.crypto.randomUuid();
    const unknownBody = await expectError(await cancelBuyer(unknown), 404, "NOT_FOUND");
    expect(JSON.stringify(unknownBody)).not.toContain(unknown);
    expect(ledgerSnapshot()).toEqual(beforeUnknown);
    expect(countRows(harness.client, "idempotency_keys")).toBe(idempotencyBefore);
  });

  it("replays the same key without a second refund or audit event", async () => {
    const funded = await buyNowOrder("Vélo rejeu annulation");
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);
    const key = harness.crypto.randomUuid();

    const first = await cancelBuyer(funded.orderId, { key });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as unknown;
    const firstDetail = unwrapOrderDetail(firstBody);
    const stored = readOrder(funded.orderId);
    const auditCount = orderAuditEvents(funded.orderId).length;
    const ledger = ledgerSnapshot();

    harness.advanceClockMs(HOUR_MS);

    const replay = await cancelBuyer(funded.orderId, { key });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapOrderDetail(replayBody)).toEqual(firstDetail);

    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(orderAuditEvents(funded.orderId)).toHaveLength(auditCount);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_CANCELLED"),
    ).toHaveLength(1);
    expect(ledgerSnapshot()).toEqual(ledger);
    expect(escrowRefunds()).toHaveLength(1);
  });

  it.each(NON_CANCELLABLE_STATUSES)(
    "rejects cancelling a %s order with 409 and no side effects",
    async (status) => {
      const order = createPreconditionOrder(status);
      const before = snapshotState(order.id);

      await expectError(await cancelBuyer(order.id), 409, "CONFLICT");

      expect(snapshotState(order.id)).toEqual(before);
      expect(escrowRefunds()).toEqual([]);
    },
  );
});

describe("no-ship auto-cancel sweep", () => {
  it("leaves the order FUNDED 1 ms before the deadline, then auto-cancels at ship_by_at", async () => {
    const funded = await buyNowOrder("Vélo échéance expédition");
    const before = ledgerSnapshot();

    harness.setRealNow(funded.shipByAt - 1);
    const early = await getOrderDetail(buyerSession, funded.orderId);
    expect(early).toMatchObject({
      status: "funded",
      cancelled_at: null,
      cancel_reason: null,
      escrow_am: funded.totalAm,
    });
    expect(readOrder(funded.orderId).status).toBe("FUNDED");
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_AUTO_CANCELLED"),
    ).toEqual([]);
    expect(ledgerSnapshot()).toEqual(before);

    harness.setRealNow(funded.shipByAt);
    const detail = await getOrderDetail(buyerSession, funded.orderId);

    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: funded.orderId,
      status: "cancelled",
      cancelled_at: funded.shipByAt,
      cancel_reason: "SHIP_DEADLINE_MISSED",
      escrow_am: 0,
      shipped_at: null,
      delivered_at: null,
      dispute: null,
      review: null,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: funded.fundedAt, actorId: buyer.id },
      { type: "ORDER_AUTO_CANCELLED", at: funded.shipByAt, actorId: null },
    ]);

    expect(readOrder(funded.orderId)).toMatchObject({
      status: "CANCELLED",
      cancelledAt: funded.shipByAt,
      cancelReason: "SHIP_DEADLINE_MISSED",
    });
    expect(getBalances(harness.client, buyer.id)).toEqual({
      ...before.buyer,
      amAvailable: before.buyer.amAvailable + funded.totalAm,
    });
    expect(createLedgerService(harness.client).getBalance(PLATFORM_AM_REVENUE)).toBe(
      before.platformRevenue,
    );
    expect(createLedgerService(harness.client).getBalance(PLATFORM_AM_ESCROW)).toBe(
      before.platformEscrow - funded.totalAm,
    );
    expectSingleEscrowRefund(buyer.id, funded.totalAm);
    expect(feeCreditCount()).toBe(0);
  });

  it("is idempotent when a later request sweeps again", async () => {
    const funded = await buyNowOrder("Vélo balayage idempotent");
    harness.setRealNow(funded.shipByAt);
    const detail = await getOrderDetail(buyerSession, funded.orderId);
    const stored = readOrder(funded.orderId);
    const auditCount = orderAuditEvents(funded.orderId).length;
    const ledger = ledgerSnapshot();

    harness.advanceClockMs(2 * DAY_MS);
    const laterSession = createAuthSession(harness, buyer);
    const later = await getOrderDetail(laterSession, funded.orderId);

    expect(later).toEqual(detail);
    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(orderAuditEvents(funded.orderId)).toHaveLength(auditCount);
    expect(ledgerSnapshot()).toEqual(ledger);
    expect(escrowRefunds()).toHaveLength(1);
  });

  it("uses ship_by_at for cancellation and sweep time for the audit on a late sweep", async () => {
    const funded = await buyNowOrder("Vélo balayage tardif");
    const sweepAt = funded.shipByAt + 2 * DAY_MS;
    harness.setRealNow(sweepAt);
    const lateSession = createAuthSession(harness, buyer);

    const detail = await getOrderDetail(lateSession, funded.orderId);

    expect(detail).toMatchObject({
      status: "cancelled",
      cancelled_at: funded.shipByAt,
      cancel_reason: "SHIP_DEADLINE_MISSED",
      escrow_am: 0,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: funded.fundedAt, actorId: buyer.id },
      { type: "ORDER_AUTO_CANCELLED", at: sweepAt, actorId: null },
    ]);
    expect(readOrder(funded.orderId)).toMatchObject({
      status: "CANCELLED",
      cancelledAt: funded.shipByAt,
      cancelReason: "SHIP_DEADLINE_MISSED",
    });
    expectSingleEscrowRefund(buyer.id, funded.totalAm);
  });

  it("does not touch SHIPPED or DELIVERED orders", async () => {
    const base = harness.clock.now();
    const shippedListing = addListing({ title: "Commande expédiée non annulée" });
    const shipped = createOrder(harness.client, {
      listing: shippedListing,
      buyer,
      status: "SHIPPED",
      now: base,
      createdAt: base,
      shipByAt: base - 2 * DAY_MS,
      shippedAt: base - HOUR_MS,
      autoConfirmAt: base + 14 * DAY_MS,
    });
    const deliveredListing = addListing({ title: "Commande livrée non annulée" });
    const delivered = createOrder(harness.client, {
      listing: deliveredListing,
      buyer,
      status: "DELIVERED",
      now: base,
      createdAt: base,
      shipByAt: base - 3 * DAY_MS,
      shippedAt: base - 2 * DAY_MS,
      deliveredAt: base - HOUR_MS,
      autoConfirmAt: base + 12 * DAY_MS,
      disputeWindowEndsAt: base + 6 * DAY_MS,
    });
    const control = await buyNowOrder("Commande témoin échéance");
    const shippedBefore = readOrder(shipped.id);
    const deliveredBefore = readOrder(delivered.id);

    harness.setRealNow(control.shipByAt);
    const shippedDetail = await getOrderDetail(buyerSession, shipped.id);
    const deliveredDetail = await getOrderDetail(buyerSession, delivered.id);

    expect(shippedDetail.status).toBe("shipped");
    expect(deliveredDetail.status).toBe("delivered");
    expect(readOrder(shipped.id)).toEqual(shippedBefore);
    expect(readOrder(delivered.id)).toEqual(deliveredBefore);
    expect(orderAuditEvents(shipped.id)).toEqual([]);
    expect(orderAuditEvents(delivered.id)).toEqual([]);
    expect(readOrder(control.orderId).status).toBe("CANCELLED");
    expect(escrowRefunds()).toHaveLength(1);
    expectSingleEscrowRefund(buyer.id, control.totalAm);
  });

  it("does not touch a manually cancelled order", async () => {
    const base = harness.clock.now();
    const cancelledListing = addListing({ title: "Commande déjà annulée" });
    const cancelled = createOrder(harness.client, {
      listing: cancelledListing,
      buyer,
      status: "CANCELLED",
      now: base - 3 * DAY_MS,
      createdAt: base - 3 * DAY_MS,
      shipByAt: base - 2 * DAY_MS,
      cancelledAt: base - 2 * DAY_MS,
      cancelReason: "BUYER_CANCELLED",
    });
    const cancelledBefore = readOrder(cancelled.id);
    const control = await buyNowOrder("Commande témoin annulation manuelle");

    harness.setRealNow(control.shipByAt);
    await getOrderDetail(buyerSession, cancelled.id);
    await getOrderDetail(buyerSession, control.orderId);

    expect(readOrder(cancelled.id)).toEqual(cancelledBefore);
    expect(orderAuditEvents(cancelled.id)).toEqual([]);
    expect(readOrder(control.orderId).status).toBe("CANCELLED");
    expect(escrowRefunds()).toHaveLength(1);
    expectSingleEscrowRefund(buyer.id, control.totalAm);
  });
});

describe("admin cancellation", () => {
  it("cancels a FUNDED order with the trimmed reason, audit metadata, and full refund", async () => {
    const funded = await buyNowOrder("Vélo annulation admin");
    const before = ledgerSnapshot();
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);

    const response = await cancelAdmin(funded.orderId, { reason: `  ${ADMIN_REASON}  ` });
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown;
    const detail = unwrapOrderDetail(body);

    expectDetailShape(detail);
    expect(detail).toMatchObject({
      id: funded.orderId,
      status: "cancelled",
      cancelled_at: cancelledAt,
      cancel_reason: ADMIN_REASON,
      escrow_am: 0,
      carrier: null,
      tracking_number: null,
      shipped_at: null,
      delivered_at: null,
      completed_at: null,
      dispute: null,
      review: null,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: funded.fundedAt, actorId: buyer.id },
      { type: "ORDER_ADMIN_CANCELLED", at: cancelledAt, actorId: admin.id },
    ]);
    expect(detail.timeline[1]?.metadata).toEqual({ reason: ADMIN_REASON });

    expect(readOrder(funded.orderId)).toMatchObject({
      status: "CANCELLED",
      cancelledAt,
      cancelReason: ADMIN_REASON,
    });
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_ADMIN_CANCELLED"),
    ).toHaveLength(1);

    const after = ledgerSnapshot();
    expect(getBalances(harness.client, buyer.id)).toEqual({
      ...before.buyer,
      amAvailable: before.buyer.amAvailable + funded.totalAm,
    });
    expect(getBalances(harness.client, seller.id)).toEqual(before.seller);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - funded.totalAm);
    expectSingleEscrowRefund(buyer.id, funded.totalAm);
    expect(feeCreditCount()).toBe(0);

    const buyerDetail = await getOrderDetail(buyerSession, funded.orderId);
    const sellerDetail = await getOrderDetail(sellerSession, funded.orderId);
    expect(buyerDetail).toEqual(detail);
    expect(sellerDetail).toEqual(detail);

    const beforeUnknown = ledgerSnapshot();
    const idempotencyBefore = countRows(harness.client, "idempotency_keys");
    const unknown = harness.crypto.randomUuid();
    const unknownBody = await expectError(await cancelAdmin(unknown), 404, "NOT_FOUND");
    expect(JSON.stringify(unknownBody)).not.toContain(unknown);
    expect(ledgerSnapshot()).toEqual(beforeUnknown);
    expect(countRows(harness.client, "idempotency_keys")).toBe(idempotencyBefore);
  });

  it("replays the same key without a second refund or audit event", async () => {
    const funded = await buyNowOrder("Vélo rejeu annulation admin");
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);
    const key = harness.crypto.randomUuid();
    const reason = "Annulation administrative";

    const first = await cancelAdmin(funded.orderId, { key, reason });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as unknown;
    const firstDetail = unwrapOrderDetail(firstBody);
    const stored = readOrder(funded.orderId);
    const auditCount = orderAuditEvents(funded.orderId).length;
    const ledger = ledgerSnapshot();

    harness.advanceClockMs(HOUR_MS);

    const replay = await cancelAdmin(funded.orderId, { key, reason });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapOrderDetail(replayBody)).toEqual(firstDetail);

    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(orderAuditEvents(funded.orderId)).toHaveLength(auditCount);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_ADMIN_CANCELLED"),
    ).toHaveLength(1);
    expect(ledgerSnapshot()).toEqual(ledger);
    expect(escrowRefunds()).toHaveLength(1);
  });

  it("rejects missing, blank, overlong, and non-string reasons with 422", async () => {
    const funded = await buyNowOrder("Vélo raison invalide");
    const before = snapshotState(funded.orderId);

    const invalidBodies: unknown[] = [
      {},
      { reason: "" },
      { reason: "   " },
      { reason: "a".repeat(201) },
      { reason: 42 },
      { reason: null },
      { reason: ["motif"] },
      { reason: { texte: "motif" } },
    ];

    for (const json of invalidBodies) {
      await expectError(await cancelAdmin(funded.orderId, { json }), 422, "VALIDATION_ERROR");
    }

    expect(snapshotState(funded.orderId)).toEqual(before);
  });

  it.each(NON_CANCELLABLE_STATUSES)(
    "rejects cancelling a %s order with 409 and no side effects",
    async (status) => {
      const order = createPreconditionOrder(status);
      const before = snapshotState(order.id);

      await expectError(await cancelAdmin(order.id), 409, "CONFLICT");

      expect(snapshotState(order.id)).toEqual(before);
      expect(escrowRefunds()).toEqual([]);
    },
  );
});

describe("cross-path cancellation invariants", () => {
  it("buyer cancel then admin cancel then sweep keeps one refund and one audit event", async () => {
    const funded = await buyNowOrder("Vélo croisement acheteur admin");
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);

    const buyerResponse = await cancelBuyer(funded.orderId);
    expect(buyerResponse.status).toBe(200);
    const buyerDetail = unwrapOrderDetail(await buyerResponse.json());
    const stored = readOrder(funded.orderId);
    const ledger = ledgerSnapshot();

    const adminResponse = await cancelAdmin(funded.orderId);
    await expectError(adminResponse, 409, "CONFLICT");
    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(ledgerSnapshot()).toEqual(ledger);

    harness.setRealNow(funded.shipByAt + DAY_MS);
    const sweptDetail = await getOrderDetail(buyerSession, funded.orderId);
    expect(sweptDetail).toEqual(buyerDetail);
    expect(escrowRefunds()).toHaveLength(1);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_ADMIN_CANCELLED"),
    ).toEqual([]);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_AUTO_CANCELLED"),
    ).toEqual([]);
  });

  it("admin cancel then buyer cancel then sweep keeps one refund and one audit event", async () => {
    const funded = await buyNowOrder("Vélo croisement admin acheteur");
    const cancelledAt = funded.fundedAt + HOUR_MS;
    harness.setRealNow(cancelledAt);

    const adminResponse = await cancelAdmin(funded.orderId);
    expect(adminResponse.status).toBe(200);
    const adminDetail = unwrapOrderDetail(await adminResponse.json());
    const stored = readOrder(funded.orderId);
    const ledger = ledgerSnapshot();

    const buyerResponse = await cancelBuyer(funded.orderId);
    await expectError(buyerResponse, 409, "CONFLICT");
    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(ledgerSnapshot()).toEqual(ledger);

    harness.setRealNow(funded.shipByAt + DAY_MS);
    const sweptDetail = await getOrderDetail(buyerSession, funded.orderId);
    expect(sweptDetail).toEqual(adminDetail);
    expect(escrowRefunds()).toHaveLength(1);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_CANCELLED"),
    ).toEqual([]);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_AUTO_CANCELLED"),
    ).toEqual([]);
  });

  it("sweep cancel then buyer and admin cancels keep one refund and one audit event", async () => {
    const funded = await buyNowOrder("Vélo croisement balayage");
    harness.setRealNow(funded.shipByAt);
    const sweptDetail = await getOrderDetail(buyerSession, funded.orderId);
    expect(sweptDetail.status).toBe("cancelled");
    const stored = readOrder(funded.orderId);
    const ledger = ledgerSnapshot();

    await expectError(await cancelBuyer(funded.orderId), 409, "CONFLICT");
    await expectError(await cancelAdmin(funded.orderId), 409, "CONFLICT");

    expect(readOrder(funded.orderId)).toEqual(stored);
    expect(ledgerSnapshot()).toEqual(ledger);
    expect(sweptDetail.cancel_reason).toBe("SHIP_DEADLINE_MISSED");
    expect(sweptDetail.cancelled_at).toBe(funded.shipByAt);
    expect(escrowRefunds()).toHaveLength(1);
    expect(
      orderAuditEvents(funded.orderId).filter((event) => event.action === "ORDER_AUTO_CANCELLED"),
    ).toHaveLength(1);
    expect(
      orderAuditEvents(funded.orderId).filter(
        (event) => event.action === "ORDER_CANCELLED" || event.action === "ORDER_ADMIN_CANCELLED",
      ),
    ).toEqual([]);
  });
});
