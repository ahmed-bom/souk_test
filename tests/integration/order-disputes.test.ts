import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, disputes, ledgerTransactions, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  DISPUTE_KEYS,
  DISPUTE_ORDER_KEYS,
  type Dispute,
  ORDER_DETAIL_DISPUTE_KEYS,
  unwrapDispute,
  unwrapDisputeList,
  unwrapDisputeResolution,
} from "../helpers/disputes.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createDispute,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  type DisputeStatus,
  getBalances,
  HOUR_MS,
  type ListingRow,
  MINUTE_MS,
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

// M6-05 dispute contract (manager-pinned, PLAN.md §5.6, §5.7, §6.4, §6.5, D-11, D-14;
// docs/API.md §8 order detail and §9 Disputes):
// - POST /orders/:id/dispute is the buyer's single dispute on a DELIVERED order while
//   now < dispute_window_ends_at. It creates one OPEN dispute, sets the order DISPUTED,
//   keeps the escrow in place, moves no ledger money, writes ORDER_DISPUTED (actor
//   buyer, metadata {reason}), and returns { data: { dispute } }. At the window
//   boundary the request-start sweep completes the order first, so the POST is 409.
// - Duplicate or unopenable orders -> 409. Every non-DELIVERED status -> 409.
// - The reason enum is NOT_AS_DESCRIBED / DAMAGED / NOT_RECEIVED / OTHER and the
//   trimmed description is 10-2,000 characters. Malformed JSON -> MALFORMED_REQUEST.
// - POST /admin/disputes/:id/resolve is admin-only, requires Idempotency-Key, and only
//   resolves an OPEN dispute on a DISPUTED order. Refund -> REFUNDED with
//   ESCROW_REFUND and completed_at null; release -> COMPLETED with ESCROW_RELEASE;
//   split -> SPLIT with ESCROW_SPLIT (buyer floor half, seller remainder). Every
//   resolution sets resolution/resolution_note/resolved_by/resolved_at and writes
//   DISPUTE_RESOLVED (actor admin, metadata {resolution}). The fee is never returned.
// - GET /disputes scopes buyers and sellers to their own orders, supports role/status
//   filters and 20/50 pagination, newest first. GET /disputes/:id is party or admin.
// - Notifications are M7-01 and are out of scope here.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Delivered orders are created through the real Buy
// Now -> ship -> confirm routes; disputes are opened and resolved through the real HTTP
// endpoints. Factory orders/disputes are preconditions only for forbidden-status and
// list/detail scoping cases. No domain, service, or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const BUYER_FUNDS = 1_000_000;
const DEFAULT_DESCRIPTION = "Article reçu endommagé.";
const DEFAULT_NOTE = "Article non conforme.";

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type DeliveredOrder = {
  orderId: string;
  listingId: string;
  listingTitle: string;
  fundedAt: number;
  shippedAt: number;
  deliveredAt: number;
  disputeWindowEndsAt: number;
  itemPriceAm: number;
  shippingAm: number;
  totalAm: number;
  feeAm: number;
};

type ExpectedTimelineEvent = {
  type: string;
  at: number;
  actorId: string | null;
  metadata?: Record<string, unknown>;
};

type LedgerLineExpectation = {
  ownerType: "PLATFORM" | "USER";
  ownerId: string;
  accountKind: string;
  currency: "AM";
  amount: number;
};

type PostDisputeOptions = {
  key?: string | null;
  reason?: string;
  description?: string;
  session?: AuthSessionCookies;
  raw?: string;
  json?: unknown;
};

type ResolveOptions = {
  key?: string | null;
  resolution?: string;
  note?: string;
  session?: AuthSessionCookies;
  json?: unknown;
};

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;
let admin: UserRow;
let stranger: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "order-disputes-seller@example.com",
  });
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-disputes-buyer@example.com",
  });
  admin = createAdmin(harness.client, {
    name: "Admin Litiges",
    email: "order-disputes-admin@example.com",
  });
  stranger = createKycUser(harness.client, {
    name: "Inconnu Litiges",
    email: "order-disputes-stranger@example.com",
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

function disputesForOrder(orderId: string): Array<typeof disputes.$inferSelect> {
  return harness.client.db.select().from(disputes).where(eq(disputes.orderId, orderId)).all();
}

function orderAuditEvents(orderId: string): Array<typeof auditLog.$inferSelect> {
  return harness.client.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "ORDER"), eq(auditLog.entityId, orderId)))
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
    .all();
}

function escrowTransactionsFor(
  type: string,
  orderId: string,
): Array<typeof ledgerTransactions.$inferSelect> {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(
      and(
        eq(ledgerTransactions.type, type),
        eq(ledgerTransactions.referenceType, "ORDER"),
        eq(ledgerTransactions.referenceId, orderId),
      ),
    )
    .all();
}

function feeCreditCount(): number {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "FEE_CREDIT"))
    .all().length;
}

function ledgerSnapshot(): {
  transactions: number;
  entries: number;
  buyer: ReturnType<typeof getBalances>;
  seller: ReturnType<typeof getBalances>;
  platformRevenue: number;
  platformEscrow: number;
} {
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

function expectDisputeShape(dispute: Dispute): void {
  expect(Object.keys(dispute).sort()).toEqual(DISPUTE_KEYS);
  if (dispute.resolved_by === null) {
    expect(dispute.resolved_by_name).toBeNull();
  } else {
    expect(dispute.resolved_by_name).toBe(admin.name);
  }
  expect(Object.keys(dispute.order).sort()).toEqual(DISPUTE_ORDER_KEYS);
  expect(dispute.status).toBe(dispute.status.toLowerCase());
  expect(dispute.reason).toMatch(/^[A-Z_]+$/);
  if (dispute.resolution !== null) {
    expect(dispute.resolution).toBe(dispute.resolution.toLowerCase());
  }
  expect(dispute.order.id).toBe(dispute.order_id);
}

function expectOrderDetailDisputeShape(dispute: NonNullable<OrderDetail["dispute"]>): void {
  expect(Object.keys(dispute).sort()).toEqual(ORDER_DETAIL_DISPUTE_KEYS);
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
    if (item.metadata !== undefined) {
      expect(event.metadata).toEqual(item.metadata);
    }
  });
}

function expectEscrowPosting(
  type: string,
  orderId: string,
  expected: readonly LedgerLineExpectation[],
): void {
  const rows = escrowTransactionsFor(type, orderId);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`expected one ${type} for order ${orderId}`);
  }
  expect(row.type).toBe(type);
  expect(row.referenceType).toBe("ORDER");
  expect(row.referenceId).toBe(orderId);

  const lines = ledgerLinesForTransaction(harness.client, row.id).map((line) => ({
    ownerType: line.ownerType,
    ownerId: line.ownerId,
    accountKind: line.accountKind,
    currency: line.currency,
    amount: line.amount,
  }));
  expect(lines).toHaveLength(expected.length);
  expect(lines).toEqual(expect.arrayContaining([...expected]));
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

async function deliveredOrder(
  title: string,
  options: { askAm?: number; shippingAm?: number } = {},
): Promise<DeliveredOrder> {
  const askAm = options.askAm ?? ASK;
  const shippingAm = options.shippingAm ?? SHIPPING;
  const listing = addListing({
    title,
    askAm,
    initialAskAm: askAm,
    minOfferAm: Math.min(MIN_OFFER, askAm - 1),
    shippingAm,
  });
  const fundedAt = harness.clock.now();
  const buyerAtFunding = createAuthSession(harness, buyer);
  const funded = await request(harness.app, `/api/v1/listings/${listing.id}/buy-now`, {
    method: "POST",
    cookies: buyerAtFunding.cookies,
    csrf: buyerAtFunding.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(funded.status).toBe(201);
  const fundedBody = (await funded.json()) as {
    data: { order: { id: string } };
  };
  const orderId = fundedBody.data.order.id;

  const shippedAt = fundedAt + HOUR_MS;
  harness.setRealNow(shippedAt);
  const sellerAtShipping = createAuthSession(harness, seller);
  const shipped = await request(harness.app, `/api/v1/orders/${orderId}/ship`, {
    method: "POST",
    cookies: sellerAtShipping.cookies,
    csrf: sellerAtShipping.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { carrier: "Amana", tracking_number: `TRK-${orderId}` },
  });
  expect(shipped.status).toBe(200);

  const deliveredAt = shippedAt + HOUR_MS;
  harness.setRealNow(deliveredAt);
  const buyerAtDelivery = createAuthSession(harness, buyer);
  const confirmed = await request(harness.app, `/api/v1/orders/${orderId}/confirm-delivery`, {
    method: "POST",
    cookies: buyerAtDelivery.cookies,
    csrf: buyerAtDelivery.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(confirmed.status).toBe(200);
  const detail = unwrapOrderDetail(await confirmed.json());
  if (detail.dispute_window_ends_at === null) {
    throw new Error("expected dispute_window_ends_at after delivery");
  }
  if (detail.delivered_at === null) {
    throw new Error("expected delivered_at after delivery");
  }

  return {
    orderId,
    listingId: listing.id,
    listingTitle: title,
    fundedAt,
    shippedAt,
    deliveredAt,
    disputeWindowEndsAt: detail.dispute_window_ends_at,
    itemPriceAm: askAm,
    shippingAm,
    totalAm: detail.total_am,
    feeAm: detail.fee_am,
  };
}

async function postDispute(orderId: string, options: PostDisputeOptions = {}): Promise<Response> {
  const session = options.session ?? createAuthSession(harness, buyer);
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  if (options.raw !== undefined) {
    return request(harness.app, `/api/v1/orders/${orderId}/dispute`, {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
      headers,
      raw: options.raw,
    });
  }
  return request(harness.app, `/api/v1/orders/${orderId}/dispute`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers,
    json:
      options.json !== undefined
        ? options.json
        : {
            reason: options.reason ?? "NOT_AS_DESCRIBED",
            description: options.description ?? DEFAULT_DESCRIPTION,
          },
  });
}

async function openDispute(orderId: string, options: PostDisputeOptions = {}): Promise<Dispute> {
  const response = await postDispute(orderId, options);
  expect(response.status).toBe(201);
  const dispute = unwrapDispute(await response.json());
  expectDisputeShape(dispute);
  return dispute;
}

async function resolveDispute(disputeId: string, options: ResolveOptions = {}): Promise<Response> {
  const session = options.session ?? createAuthSession(harness, admin);
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return request(harness.app, `/api/v1/admin/disputes/${disputeId}/resolve`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers,
    json:
      options.json !== undefined
        ? options.json
        : {
            resolution: options.resolution ?? "refund",
            note: options.note ?? DEFAULT_NOTE,
          },
  });
}

async function getDisputeDetail(disputeId: string, session: AuthSessionCookies): Promise<Dispute> {
  const response = await request(harness.app, `/api/v1/disputes/${disputeId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  const dispute = unwrapDispute(await response.json());
  expectDisputeShape(dispute);
  return dispute;
}

async function getOrderDetail(orderId: string, session: AuthSessionCookies): Promise<OrderDetail> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return unwrapOrderDetail(await response.json());
}

function createPreconditionOrder(
  status: OrderStatus,
  index: number,
  options: { openDispute?: boolean } = {},
): OrderRow {
  const now = harness.clock.now();
  const listing = addListing({ title: `Commande précondition ${status} ${index}` });
  const order = createOrder(harness.client, {
    listing,
    buyer,
    status,
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
    ...(status === "SHIPPED" ? { shippedAt: now - HOUR_MS, autoConfirmAt: now + 14 * DAY_MS } : {}),
    ...(status === "DELIVERED" || status === "DISPUTED"
      ? {
          shippedAt: now - 2 * DAY_MS,
          deliveredAt: now - DAY_MS,
          autoConfirmAt: now + 12 * DAY_MS,
          disputeWindowEndsAt: now + 6 * DAY_MS,
        }
      : {}),
    ...(status === "COMPLETED" || status === "SPLIT" ? { completedAt: now - DAY_MS } : {}),
    ...(status === "CANCELLED"
      ? { cancelledAt: now - DAY_MS, cancelReason: "BUYER_CANCELLED" }
      : {}),
  });
  if (status === "DISPUTED" && options.openDispute !== false) {
    createDispute(harness.client, {
      order,
      openedBy: buyer,
      status: "OPEN",
      createdAt: now - HOUR_MS,
    });
  }
  return order;
}

type SeedDisputeOptions = {
  orderSeller?: UserRow;
  orderBuyer?: UserRow;
  orderStatus?: OrderStatus;
  disputeStatus?: DisputeStatus;
  createdAt: number;
  title?: string;
  resolution?: "REFUND" | "RELEASE" | "SPLIT" | null;
  resolutionNote?: string | null;
};

function seedDispute(options: SeedDisputeOptions): {
  order: OrderRow;
  dispute: typeof disputes.$inferSelect;
} {
  const orderSeller = options.orderSeller ?? seller;
  const orderBuyer = options.orderBuyer ?? buyer;
  const orderStatus = options.orderStatus ?? "DISPUTED";
  const disputeStatus = options.disputeStatus ?? "OPEN";
  const now = options.createdAt;
  const listing = addListing({
    seller: orderSeller,
    title: options.title ?? `Litige précondition ${now}`,
  });
  const order = createOrder(harness.client, {
    listing,
    buyer: orderBuyer,
    status: orderStatus,
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
    shippedAt: now - 2 * HOUR_MS,
    deliveredAt: now - HOUR_MS,
    autoConfirmAt: now + 12 * DAY_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
    ...(orderStatus === "COMPLETED" || orderStatus === "SPLIT"
      ? { completedAt: now + HOUR_MS }
      : {}),
  });
  const dispute = createDispute(harness.client, {
    order,
    openedBy: orderBuyer,
    status: disputeStatus,
    createdAt: now,
    resolution: options.resolution ?? null,
    resolutionNote:
      options.resolutionNote ?? (disputeStatus === "OPEN" ? null : "Note de résolution"),
    resolvedBy: disputeStatus === "OPEN" ? null : admin,
    resolvedAt: disputeStatus === "OPEN" ? null : now + HOUR_MS,
  });
  return { order, dispute };
}

function expectAllTransactionsBalanced(): number {
  const transactions = harness.client.db
    .select({ id: ledgerTransactions.id })
    .from(ledgerTransactions)
    .all();
  for (const transaction of transactions) {
    const lines = ledgerLinesForTransaction(harness.client, transaction.id);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
  }
  return transactions.length;
}

describe("opening a dispute", () => {
  it("creates the single OPEN dispute, freezes escrow, and writes the buyer audit with no ledger movement", async () => {
    const delivered = await deliveredOrder("Vélo litige ouverture");
    const openedAt = delivered.deliveredAt + HOUR_MS;
    harness.setRealNow(openedAt);

    const before = ledgerSnapshot();
    const orderBefore = readOrder(delivered.orderId);
    const auditBefore = countRows(harness.client, "audit_log");

    const dispute = await openDispute(delivered.orderId);

    expect(dispute).toMatchObject({
      order_id: delivered.orderId,
      reason: "NOT_AS_DESCRIBED",
      description: DEFAULT_DESCRIPTION,
      status: "open",
      resolution: null,
      resolution_note: null,
      opened_by: buyer.id,
      opened_at: openedAt,
      resolved_by: null,
      resolved_by_name: null,
      resolved_at: null,
    });
    expect(dispute.order).toMatchObject({
      id: delivered.orderId,
      listing_id: delivered.listingId,
      listing_title: delivered.listingTitle,
      buyer_id: buyer.id,
      seller_id: seller.id,
      buyer_name: buyer.name,
      seller_name: seller.name,
      item_price_am: delivered.itemPriceAm,
      shipping_am: delivered.shippingAm,
      total_am: delivered.totalAm,
      fee_am: delivered.feeAm,
      status: "disputed",
      created_at: delivered.fundedAt,
      delivered_at: delivered.deliveredAt,
      dispute_window_ends_at: delivered.disputeWindowEndsAt,
    });

    const rows = disputesForOrder(delivered.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: dispute.id,
      orderId: delivered.orderId,
      openedBy: buyer.id,
      reason: "NOT_AS_DESCRIBED",
      description: DEFAULT_DESCRIPTION,
      status: "OPEN",
      resolution: null,
      resolutionNote: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: openedAt,
    });

    const stored = readOrder(delivered.orderId);
    expect(stored.status).toBe("DISPUTED");
    expect(stored.totalAm).toBe(delivered.totalAm);
    expect(stored.feeAm).toBe(delivered.feeAm);

    const buyerSession = createAuthSession(harness, buyer);
    const detail = await getOrderDetail(delivered.orderId, buyerSession);
    expect(detail).toMatchObject({
      status: "disputed",
      escrow_am: delivered.totalAm,
      completed_at: null,
      delivered_at: delivered.deliveredAt,
      dispute_window_ends_at: delivered.disputeWindowEndsAt,
    });
    if (detail.dispute === null) {
      throw new Error("expected the order detail to include the dispute");
    }
    expectOrderDetailDisputeShape(detail.dispute);
    expect(detail.dispute).toMatchObject({
      id: dispute.id,
      reason: "NOT_AS_DESCRIBED",
      description: DEFAULT_DESCRIPTION,
      status: "open",
      resolution: null,
      resolution_note: null,
      opened_at: openedAt,
      resolved_at: null,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: delivered.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: delivered.shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: delivered.deliveredAt, actorId: buyer.id },
      {
        type: "ORDER_DISPUTED",
        at: openedAt,
        actorId: buyer.id,
        metadata: { reason: "NOT_AS_DESCRIBED" },
      },
    ]);

    const disputedEvents = orderAuditEvents(delivered.orderId).filter(
      (event) => event.action === "ORDER_DISPUTED",
    );
    expect(disputedEvents).toHaveLength(1);
    expect(disputedEvents[0]).toMatchObject({
      actorId: buyer.id,
      entityType: "ORDER",
      entityId: delivered.orderId,
      metadataJson: JSON.stringify({ reason: "NOT_AS_DESCRIBED" }),
      createdAt: openedAt,
    });
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore + 1);

    expect(readOrder(delivered.orderId)).toMatchObject({
      status: "DISPUTED",
      totalAm: orderBefore.totalAm,
      feeAm: orderBefore.feeAm,
      deliveredAt: orderBefore.deliveredAt,
      disputeWindowEndsAt: orderBefore.disputeWindowEndsAt,
      completedAt: null,
    });
    expect(ledgerSnapshot()).toEqual(before);
    expect(escrowTransactionsFor("ESCROW_REFUND", delivered.orderId)).toEqual([]);
    expect(escrowTransactionsFor("ESCROW_RELEASE", delivered.orderId)).toEqual([]);
    expect(escrowTransactionsFor("ESCROW_SPLIT", delivered.orderId)).toEqual([]);
  });

  it("accepts a dispute 1 ms before dispute_window_ends_at", async () => {
    const delivered = await deliveredOrder("Vélo litige dernière milliseconde");
    const openedAt = delivered.disputeWindowEndsAt - 1;
    harness.setRealNow(openedAt);

    const dispute = await openDispute(delivered.orderId);

    expect(dispute.opened_at).toBe(openedAt);
    expect(dispute.status).toBe("open");
    expect(readOrder(delivered.orderId).status).toBe("DISPUTED");
    expect(disputesForOrder(delivered.orderId)).toHaveLength(1);
  });

  it("returns 409 at the boundary after the request-start sweep completes the order first", async () => {
    const delivered = await deliveredOrder("Vélo litige limite fenêtre");
    const boundary = delivered.disputeWindowEndsAt;
    harness.setRealNow(boundary);
    const before = ledgerSnapshot();

    await expectError(await postDispute(delivered.orderId), 409, "CONFLICT");

    expect(disputesForOrder(delivered.orderId)).toEqual([]);
    const stored = readOrder(delivered.orderId);
    expect(stored).toMatchObject({
      status: "COMPLETED",
      completedAt: boundary,
      updatedAt: boundary,
    });
    expect(escrowTransactionsFor("ESCROW_RELEASE", delivered.orderId)).toHaveLength(1);
    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + delivered.totalAm);
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
  });

  it("rejects a duplicate dispute with 409 and keeps exactly one row", async () => {
    const delivered = await deliveredOrder("Vélo litige doublon");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const first = await openDispute(delivered.orderId);

    const before = {
      order: readOrder(delivered.orderId),
      disputes: countRows(harness.client, "disputes"),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };
    harness.advanceClockMs(HOUR_MS);

    await expectError(await postDispute(delivered.orderId), 409, "CONFLICT");

    expect(disputesForOrder(delivered.orderId)).toHaveLength(1);
    expect(disputesForOrder(delivered.orderId)[0]?.id).toBe(first.id);
    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "disputes")).toBe(before.disputes);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });

  it("replays an identical dispute request with the same key without a second row or audit", async () => {
    const delivered = await deliveredOrder("Vélo litige rejeu");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const key = harness.crypto.randomUuid();
    const firstResponse = await postDispute(delivered.orderId, { key });
    expect(firstResponse.status).toBe(201);
    const firstBody = (await firstResponse.json()) as unknown;
    const first = unwrapDispute(firstBody);
    const before = {
      order: readOrder(delivered.orderId),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };

    harness.advanceClockMs(HOUR_MS);

    const replayResponse = await postDispute(delivered.orderId, { key });
    expect(replayResponse.status).toBe(201);
    const replayBody = (await replayResponse.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapDispute(replayBody)).toEqual(first);

    expect(disputesForOrder(delivered.orderId)).toHaveLength(1);
    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });

  it.each([
    "FUNDED",
    "SHIPPED",
    "DISPUTED",
    "COMPLETED",
    "REFUNDED",
    "SPLIT",
    "CANCELLED",
  ] as const)("rejects opening a dispute on a %s order with 409", async (status) => {
    const order = createPreconditionOrder(status, 1);
    const disputesBefore = countRows(harness.client, "disputes");
    const before = {
      order: readOrder(order.id),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };

    await expectError(await postDispute(order.id), 409, "CONFLICT");

    expect(readOrder(order.id)).toEqual(before.order);
    expect(countRows(harness.client, "disputes")).toBe(disputesBefore);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });
});

describe("dispute validation", () => {
  it("rejects an invalid reason or description with 422 and no side effects", async () => {
    const delivered = await deliveredOrder("Vélo litige validation");
    const before = {
      order: readOrder(delivered.orderId),
      audit: countRows(harness.client, "audit_log"),
      idempotency: countRows(harness.client, "idempotency_keys"),
      ledger: ledgerSnapshot(),
    };

    const invalidBodies: unknown[] = [
      { description: DEFAULT_DESCRIPTION },
      { reason: "BROKEN", description: DEFAULT_DESCRIPTION },
      { reason: 42, description: DEFAULT_DESCRIPTION },
      { reason: "NOT_AS_DESCRIBED" },
      { reason: "NOT_AS_DESCRIBED", description: "123456789" },
      { reason: "NOT_AS_DESCRIBED", description: "a".repeat(2_001) },
      { reason: "NOT_AS_DESCRIBED", description: "          " },
      { reason: "NOT_AS_DESCRIBED", description: 42 },
    ];

    for (const json of invalidBodies) {
      await expectError(await postDispute(delivered.orderId, { json }), 422, "VALIDATION_ERROR");
    }

    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(disputesForOrder(delivered.orderId)).toEqual([]);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
    expect(countRows(harness.client, "idempotency_keys")).toBe(before.idempotency);
  });

  it("trims the description and accepts exactly 10 and 2,000 characters", async () => {
    const shortOrder = await deliveredOrder("Vélo litige description 10");
    harness.setRealNow(shortOrder.deliveredAt + HOUR_MS);
    const ten = "a".repeat(10);
    const shortDispute = await openDispute(shortOrder.orderId, {
      description: `  ${ten}  `,
    });
    expect(shortDispute.description).toBe(ten);
    expect(disputesForOrder(shortOrder.orderId)[0]?.description).toBe(ten);

    const longOrder = await deliveredOrder("Vélo litige description 2000");
    harness.setRealNow(longOrder.deliveredAt + HOUR_MS);
    const long = "b".repeat(2_000);
    const longDispute = await openDispute(longOrder.orderId, { description: long });
    expect(longDispute.description).toBe(long);
    expect(longDispute.description).toHaveLength(2_000);
    expect(disputesForOrder(longOrder.orderId)[0]?.description).toBe(long);
  });

  it("rejects malformed JSON with MALFORMED_REQUEST", async () => {
    const delivered = await deliveredOrder("Vélo litige JSON illisible");
    const idempotencyBefore = countRows(harness.client, "idempotency_keys");

    await expectError(
      await postDispute(delivered.orderId, { raw: "{not-json" }),
      400,
      "MALFORMED_REQUEST",
    );

    expect(readOrder(delivered.orderId).status).toBe("DELIVERED");
    expect(disputesForOrder(delivered.orderId)).toEqual([]);
    expect(countRows(harness.client, "idempotency_keys")).toBe(idempotencyBefore);
  });
});

describe("open dispute freezes escrow", () => {
  it("keeps a DISPUTED order and its escrow untouched after the window passes", async () => {
    const delivered = await deliveredOrder("Vélo litige gel du séquestre");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    await openDispute(delivered.orderId);

    const before = {
      order: readOrder(delivered.orderId),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
      releases: escrowTransactionsFor("ESCROW_RELEASE", delivered.orderId).length,
    };

    harness.setRealNow(delivered.disputeWindowEndsAt + 2 * DAY_MS);
    const buyerSession = createAuthSession(harness, buyer);
    const detail = await getOrderDetail(delivered.orderId, buyerSession);

    expect(detail).toMatchObject({
      status: "disputed",
      escrow_am: delivered.totalAm,
      completed_at: null,
      dispute_window_ends_at: delivered.disputeWindowEndsAt,
    });
    expect(detail.dispute?.status).toBe("open");
    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
    expect(escrowTransactionsFor("ESCROW_RELEASE", delivered.orderId)).toHaveLength(
      before.releases,
    );
  });
});

describe("admin resolution", () => {
  it("refunds the whole escrow to the buyer, keeps the fee, and leaves completed_at null", async () => {
    const delivered = await deliveredOrder("Vélo résolution remboursement");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);

    const resolveAt = delivered.deliveredAt + DAY_MS;
    harness.setRealNow(resolveAt);
    const before = {
      ...ledgerSnapshot(),
      feeCredits: feeCreditCount(),
      audit: countRows(harness.client, "audit_log"),
    };

    const response = await resolveDispute(dispute.id, {
      resolution: "refund",
      note: `  ${DEFAULT_NOTE}  `,
    });
    expect(response.status).toBe(200);
    const body = unwrapDisputeResolution(await response.json());

    expect(body.dispute).toMatchObject({
      id: dispute.id,
      order_id: delivered.orderId,
      status: "resolved_refund",
      resolution: "refund",
      resolution_note: DEFAULT_NOTE,
      resolved_by: admin.id,
      resolved_by_name: admin.name,
      resolved_at: resolveAt,
      opened_by: buyer.id,
      opened_at: dispute.opened_at,
    });
    expect(body.order).toMatchObject({
      id: delivered.orderId,
      status: "refunded",
      escrow_am: 0,
      completed_at: null,
      cancelled_at: null,
      cancel_reason: null,
      fee_am: delivered.feeAm,
      total_am: delivered.totalAm,
    });
    expectOrderDetailDisputeShape(body.order.dispute as NonNullable<OrderDetail["dispute"]>);
    expect(body.order.dispute).toMatchObject({
      id: dispute.id,
      status: "resolved_refund",
      resolution: "refund",
      resolution_note: DEFAULT_NOTE,
      resolved_at: resolveAt,
    });
    expectTimeline(body.order, [
      { type: "ORDER_FUNDED", at: delivered.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: delivered.shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: delivered.deliveredAt, actorId: buyer.id },
      {
        type: "ORDER_DISPUTED",
        at: dispute.opened_at,
        actorId: buyer.id,
        metadata: { reason: dispute.reason },
      },
      {
        type: "DISPUTE_RESOLVED",
        at: resolveAt,
        actorId: admin.id,
        metadata: { resolution: "refund" },
      },
    ]);

    expect(readOrder(delivered.orderId)).toMatchObject({
      status: "REFUNDED",
      completedAt: null,
      feeAm: delivered.feeAm,
    });
    expect(disputesForOrder(delivered.orderId)[0]).toMatchObject({
      status: "RESOLVED_REFUND",
      resolution: "REFUND",
      resolutionNote: DEFAULT_NOTE,
      resolvedBy: admin.id,
      resolvedAt: resolveAt,
    });

    expectEscrowPosting("ESCROW_REFUND", delivered.orderId, [
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: -delivered.totalAm,
      },
      {
        ownerType: "USER",
        ownerId: buyer.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: delivered.totalAm,
      },
    ]);

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 2);
    expect(after.buyer).toEqual({
      ...before.buyer,
      amAvailable: before.buyer.amAvailable + delivered.totalAm,
    });
    expect(after.seller).toEqual(before.seller);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
    expect(feeCreditCount()).toBe(before.feeCredits);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit + 1);

    const resolvedEvents = orderAuditEvents(delivered.orderId).filter(
      (event) => event.action === "DISPUTE_RESOLVED",
    );
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]).toMatchObject({
      actorId: admin.id,
      metadataJson: JSON.stringify({ resolution: "refund" }),
      createdAt: resolveAt,
    });
  });

  it("releases the whole escrow to the seller and completes the order at the resolution time", async () => {
    const delivered = await deliveredOrder("Vélo résolution versement");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);

    const resolveAt = delivered.deliveredAt + DAY_MS;
    harness.setRealNow(resolveAt);
    const before = {
      ...ledgerSnapshot(),
      feeCredits: feeCreditCount(),
    };

    const response = await resolveDispute(dispute.id, {
      resolution: "release",
      note: DEFAULT_NOTE,
    });
    expect(response.status).toBe(200);
    const body = unwrapDisputeResolution(await response.json());

    expect(body.dispute).toMatchObject({
      status: "resolved_release",
      resolution: "release",
      resolution_note: DEFAULT_NOTE,
      resolved_by: admin.id,
      resolved_by_name: admin.name,
      resolved_at: resolveAt,
    });
    expect(body.order).toMatchObject({
      status: "completed",
      escrow_am: 0,
      completed_at: resolveAt,
      cancelled_at: null,
      fee_am: delivered.feeAm,
    });

    expect(readOrder(delivered.orderId)).toMatchObject({
      status: "COMPLETED",
      completedAt: resolveAt,
      feeAm: delivered.feeAm,
    });
    expect(disputesForOrder(delivered.orderId)[0]).toMatchObject({
      status: "RESOLVED_RELEASE",
      resolution: "RELEASE",
      resolutionNote: DEFAULT_NOTE,
      resolvedBy: admin.id,
      resolvedAt: resolveAt,
    });

    expectEscrowPosting("ESCROW_RELEASE", delivered.orderId, [
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: -delivered.totalAm,
      },
      {
        ownerType: "USER",
        ownerId: seller.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: delivered.totalAm,
      },
    ]);

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 2);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + delivered.totalAm);
    expect(after.buyer).toEqual(before.buyer);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
    expect(feeCreditCount()).toBe(before.feeCredits);

    const resolvedEvents = orderAuditEvents(delivered.orderId).filter(
      (event) => event.action === "DISPUTE_RESOLVED",
    );
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]).toMatchObject({
      actorId: admin.id,
      metadataJson: JSON.stringify({ resolution: "release" }),
      createdAt: resolveAt,
    });
  });

  it("splits an odd total with the buyer taking the floor half and the seller the remainder", async () => {
    const delivered = await deliveredOrder("Vélo résolution partage impair", {
      askAm: 50_001,
      shippingAm: 3_000,
    });
    expect(delivered.totalAm).toBe(53_001);
    expect(delivered.totalAm % 2).toBe(1);
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);

    const resolveAt = delivered.deliveredAt + DAY_MS;
    harness.setRealNow(resolveAt);
    const before = {
      ...ledgerSnapshot(),
      feeCredits: feeCreditCount(),
    };
    const buyerShare = Math.floor(delivered.totalAm / 2);
    const sellerShare = delivered.totalAm - buyerShare;
    expect(buyerShare).toBe(26_500);
    expect(sellerShare).toBe(26_501);

    const response = await resolveDispute(dispute.id, {
      resolution: "split",
      note: DEFAULT_NOTE,
    });
    expect(response.status).toBe(200);
    const body = unwrapDisputeResolution(await response.json());

    expect(body.dispute).toMatchObject({
      status: "resolved_split",
      resolution: "split",
      resolution_note: DEFAULT_NOTE,
      resolved_by: admin.id,
      resolved_by_name: admin.name,
      resolved_at: resolveAt,
    });
    expect(body.order).toMatchObject({
      status: "split",
      escrow_am: 0,
      completed_at: resolveAt,
      fee_am: delivered.feeAm,
    });

    expect(readOrder(delivered.orderId)).toMatchObject({
      status: "SPLIT",
      completedAt: resolveAt,
      feeAm: delivered.feeAm,
    });
    expect(disputesForOrder(delivered.orderId)[0]).toMatchObject({
      status: "RESOLVED_SPLIT",
      resolution: "SPLIT",
      resolvedBy: admin.id,
      resolvedAt: resolveAt,
    });

    expectEscrowPosting("ESCROW_SPLIT", delivered.orderId, [
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        accountKind: "PLATFORM_AM_ESCROW",
        currency: "AM",
        amount: -delivered.totalAm,
      },
      {
        ownerType: "USER",
        ownerId: buyer.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: buyerShare,
      },
      {
        ownerType: "USER",
        ownerId: seller.id,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: sellerShare,
      },
    ]);

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 3);
    expect(after.buyer.amAvailable).toBe(before.buyer.amAvailable + buyerShare);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + sellerShare);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
    expect(feeCreditCount()).toBe(before.feeCredits);

    const resolvedEvents = orderAuditEvents(delivered.orderId).filter(
      (event) => event.action === "DISPUTE_RESOLVED",
    );
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]).toMatchObject({
      actorId: admin.id,
      metadataJson: JSON.stringify({ resolution: "split" }),
      createdAt: resolveAt,
    });
  });

  it("trims and accepts a 1-character note", async () => {
    const delivered = await deliveredOrder("Vélo résolution note un");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);
    harness.advanceClockMs(HOUR_MS);

    const response = await resolveDispute(dispute.id, {
      resolution: "release",
      note: "  x  ",
    });
    expect(response.status).toBe(200);
    const body = unwrapDisputeResolution(await response.json());
    expect(body.dispute.resolution_note).toBe("x");
    expect(disputesForOrder(delivered.orderId)[0]?.resolutionNote).toBe("x");
  });

  it("accepts a 500-character note", async () => {
    const delivered = await deliveredOrder("Vélo résolution note 500");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);
    harness.advanceClockMs(HOUR_MS);
    const note = "n".repeat(500);

    const response = await resolveDispute(dispute.id, {
      resolution: "split",
      note,
    });
    expect(response.status).toBe(200);
    const body = unwrapDisputeResolution(await response.json());
    expect(body.dispute.resolution_note).toBe(note);
    expect(body.dispute.resolution_note).toHaveLength(500);
  });

  it("rejects an empty, whitespace-only, or 501-character note and an invalid resolution with 422", async () => {
    const delivered = await deliveredOrder("Vélo résolution validation");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);
    const before = {
      order: readOrder(delivered.orderId),
      disputes: countRows(harness.client, "disputes"),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };

    const invalidBodies: unknown[] = [
      { resolution: "refund", note: "" },
      { resolution: "refund", note: "   " },
      { resolution: "refund", note: "n".repeat(501) },
      { resolution: "refund" },
      { resolution: "half", note: DEFAULT_NOTE },
      { resolution: "REFUND", note: DEFAULT_NOTE },
      { note: DEFAULT_NOTE },
    ];

    for (const json of invalidBodies) {
      await expectError(await resolveDispute(dispute.id, { json }), 422, "VALIDATION_ERROR");
    }

    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "disputes")).toBe(before.disputes);
    expect(disputesForOrder(delivered.orderId)[0]?.status).toBe("OPEN");
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });

  it("rejects a non-OPEN dispute or a non-DISPUTED order with 409", async () => {
    const deliveredOnly = createPreconditionOrder("DELIVERED", 2);
    const openOnDelivered = createDispute(harness.client, {
      order: deliveredOnly,
      openedBy: buyer,
      status: "OPEN",
      createdAt: harness.clock.now() - HOUR_MS,
    });

    const disputedOrder = createPreconditionOrder("DISPUTED", 3, { openDispute: false });
    const resolvedDispute = createDispute(harness.client, {
      order: disputedOrder,
      openedBy: buyer,
      status: "RESOLVED_REFUND",
      resolution: "REFUND",
      resolutionNote: "Déjà résolu.",
      resolvedBy: admin,
      resolvedAt: harness.clock.now() - HOUR_MS,
      createdAt: harness.clock.now() - DAY_MS,
    });

    const before = {
      delivered: readOrder(deliveredOnly.id),
      disputed: readOrder(disputedOrder.id),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };

    await expectError(
      await resolveDispute(openOnDelivered.id, { resolution: "refund" }),
      409,
      "CONFLICT",
    );
    await expectError(
      await resolveDispute(resolvedDispute.id, { resolution: "release" }),
      409,
      "CONFLICT",
    );

    expect(readOrder(deliveredOnly.id)).toEqual(before.delivered);
    expect(readOrder(disputedOrder.id)).toEqual(before.disputed);
    expect(disputesForOrder(deliveredOnly.id)[0]?.status).toBe("OPEN");
    expect(disputesForOrder(disputedOrder.id)[0]?.status).toBe("RESOLVED_REFUND");
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });

  it("replays an identical resolve request with the same key, then rejects a second distinct resolve", async () => {
    const delivered = await deliveredOrder("Vélo résolution rejeu");
    harness.setRealNow(delivered.deliveredAt + HOUR_MS);
    const dispute = await openDispute(delivered.orderId);
    harness.advanceClockMs(HOUR_MS);
    const key = harness.crypto.randomUuid();

    const firstResponse = await resolveDispute(dispute.id, {
      key,
      resolution: "refund",
      note: DEFAULT_NOTE,
    });
    expect(firstResponse.status).toBe(200);
    const firstBody = (await firstResponse.json()) as unknown;
    const first = unwrapDisputeResolution(firstBody);
    const before = {
      order: readOrder(delivered.orderId),
      dispute: disputesForOrder(delivered.orderId)[0],
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
    };

    harness.advanceClockMs(HOUR_MS);

    const replayResponse = await resolveDispute(dispute.id, {
      key,
      resolution: "refund",
      note: DEFAULT_NOTE,
    });
    expect(replayResponse.status).toBe(200);
    const replayBody = (await replayResponse.json()) as unknown;
    expect(replayBody).toEqual(firstBody);
    expect(unwrapDisputeResolution(replayBody)).toEqual(first);

    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(disputesForOrder(delivered.orderId)[0]).toEqual(before.dispute);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
    expect(escrowTransactionsFor("ESCROW_REFUND", delivered.orderId)).toHaveLength(1);

    await expectError(
      await resolveDispute(dispute.id, { resolution: "release", note: DEFAULT_NOTE }),
      409,
      "CONFLICT",
    );
    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(disputesForOrder(delivered.orderId)[0]).toEqual(before.dispute);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
  });
});

describe("dispute list and detail", () => {
  it("scopes the list to the caller's own orders and honors the role filter", async () => {
    const base = harness.clock.now();
    const nobody = createKycUser(harness.client, {
      name: "Personne Litiges",
      email: "order-disputes-nobody@example.com",
    });
    const buyerAsSellerDispute = seedDispute({
      orderSeller: buyer,
      orderBuyer: stranger,
      createdAt: base + MINUTE_MS,
      title: "Litige vente de l'acheteur",
    });
    const buyerAsBuyerDispute = seedDispute({
      orderSeller: seller,
      orderBuyer: buyer,
      createdAt: base + 2 * MINUTE_MS,
      title: "Litige achat de l'acheteur",
    });
    const unrelatedDispute = seedDispute({
      orderSeller: admin,
      orderBuyer: nobody,
      createdAt: base + 3 * MINUTE_MS,
      title: "Litige sans rapport",
    });

    const buyerSession = createAuthSession(harness, buyer);
    const sellerSession = createAuthSession(harness, seller);
    const strangerSession = createAuthSession(harness, stranger);
    const nobodySession = createAuthSession(harness, nobody);
    const adminSession = createAuthSession(harness, admin);

    const all = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: buyerSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(all.total).toBe(2);
    expect(all.data.map((item) => item.id)).toEqual([
      buyerAsBuyerDispute.dispute.id,
      buyerAsSellerDispute.dispute.id,
    ]);
    expect(all.data.map((item) => item.opened_at)).toEqual([
      base + 2 * MINUTE_MS,
      base + MINUTE_MS,
    ]);
    for (const dispute of all.data) {
      expectDisputeShape(dispute);
      expect(dispute.opened_by).toBe(dispute.order.buyer_id);
    }

    const asBuyer = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes?role=buyer", {
          cookies: buyerSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(asBuyer.total).toBe(1);
    expect(asBuyer.data[0]?.id).toBe(buyerAsBuyerDispute.dispute.id);
    expect(asBuyer.data[0]?.order.buyer_id).toBe(buyer.id);

    const asSeller = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes?role=seller", {
          cookies: buyerSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(asSeller.total).toBe(1);
    expect(asSeller.data[0]?.id).toBe(buyerAsSellerDispute.dispute.id);
    expect(asSeller.data[0]?.order.seller_id).toBe(buyer.id);

    const sellerList = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: sellerSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(sellerList.total).toBe(1);
    expect(sellerList.data[0]?.id).toBe(buyerAsBuyerDispute.dispute.id);

    const strangerList = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: strangerSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(strangerList.total).toBe(1);
    expect(strangerList.data[0]?.id).toBe(buyerAsSellerDispute.dispute.id);
    expect(strangerList.data[0]?.order.buyer_id).toBe(stranger.id);

    const nobodyList = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: nobodySession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(nobodyList.total).toBe(1);
    expect(nobodyList.data[0]?.id).toBe(unrelatedDispute.dispute.id);

    const adminList = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: adminSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(adminList.total).toBe(3);
    expect(adminList.data).toHaveLength(3);
  });

  it("filters by status and paginates at 20 by default and 50 at most", async () => {
    const base = harness.clock.now();
    const listing = addListing({ title: "Annonce pagination litiges" });
    const ids: string[] = [];
    for (let index = 1; index <= 25; index += 1) {
      const createdAt = base + index * MINUTE_MS;
      const order = createOrder(harness.client, {
        listing,
        buyer,
        status: "DISPUTED",
        now: createdAt,
        createdAt,
        shipByAt: createdAt + 3 * DAY_MS,
        deliveredAt: createdAt - HOUR_MS,
        disputeWindowEndsAt: createdAt + 6 * DAY_MS,
      });
      const dispute = createDispute(harness.client, {
        order,
        openedBy: buyer,
        createdAt,
      });
      ids.push(dispute.id);
    }

    const adminSession = createAuthSession(harness, admin);
    const defaultPage = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes", {
          cookies: adminSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(defaultPage.page).toBe(1);
    expect(defaultPage.limit).toBe(20);
    expect(defaultPage.total).toBe(25);
    expect(defaultPage.data).toHaveLength(20);
    expect(defaultPage.data.map((item) => item.id)).toEqual(ids.slice(-20).reverse());

    const secondPage = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes?page=2", {
          cookies: adminSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(secondPage.page).toBe(2);
    expect(secondPage.limit).toBe(20);
    expect(secondPage.data).toHaveLength(5);
    expect(secondPage.data.map((item) => item.id)).toEqual(ids.slice(0, 5).reverse());

    const maxPage = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes?limit=50", {
          cookies: adminSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(maxPage.limit).toBe(50);
    expect(maxPage.data).toHaveLength(25);

    const overMax = await request(harness.app, "/api/v1/disputes?limit=51", {
      cookies: adminSession.cookies,
    });
    await expectError(overMax, 422, "VALIDATION_ERROR");

    const zeroPage = await request(harness.app, "/api/v1/disputes?page=0", {
      cookies: adminSession.cookies,
    });
    await expectError(zeroPage, 422, "VALIDATION_ERROR");

    const resolved = seedDispute({
      createdAt: base + 30 * MINUTE_MS,
      orderStatus: "REFUNDED",
      disputeStatus: "RESOLVED_REFUND",
      resolution: "REFUND",
    });
    const filtered = unwrapDisputeList(
      await (async () => {
        const response = await request(harness.app, "/api/v1/disputes?status=resolved_refund", {
          cookies: adminSession.cookies,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(filtered.total).toBe(1);
    expect(filtered.data[0]?.id).toBe(resolved.dispute.id);
    expect(filtered.data[0]?.status).toBe("resolved_refund");
    expect(filtered.data[0]?.resolution).toBe("refund");
    expect(filtered.data[0]?.resolved_by).toBe(admin.id);
    expect(filtered.data[0]?.resolved_by_name).toBe(admin.name);

    const invalidStatus = await request(harness.app, "/api/v1/disputes?status=bogus", {
      cookies: adminSession.cookies,
    });
    await expectError(invalidStatus, 422, "VALIDATION_ERROR");
  });

  it("lets both parties and an admin read the exact dispute detail, and hides it from others", async () => {
    const seeded = seedDispute({
      createdAt: harness.clock.now(),
      title: "Litige lecture détail",
    });
    const buyerSession = createAuthSession(harness, buyer);
    const sellerSession = createAuthSession(harness, seller);
    const strangerSession = createAuthSession(harness, stranger);
    const adminSession = createAuthSession(harness, admin);

    const asBuyer = await getDisputeDetail(seeded.dispute.id, buyerSession);
    const asSeller = await getDisputeDetail(seeded.dispute.id, sellerSession);
    const asAdmin = await getDisputeDetail(seeded.dispute.id, adminSession);
    expect(asSeller).toEqual(asBuyer);
    expect(asAdmin).toEqual(asBuyer);
    expect(asBuyer).toMatchObject({
      id: seeded.dispute.id,
      order_id: seeded.order.id,
      reason: "NOT_AS_DESCRIBED",
      status: "open",
      resolution: null,
      opened_by: buyer.id,
      resolved_by: null,
      resolved_by_name: null,
      resolved_at: null,
    });
    expect(asBuyer.order).toMatchObject({
      id: seeded.order.id,
      status: "disputed",
      buyer_id: buyer.id,
      seller_id: seller.id,
      total_am: seeded.order.totalAm,
    });

    const forbidden = await request(harness.app, `/api/v1/disputes/${seeded.dispute.id}`, {
      cookies: strangerSession.cookies,
    });
    await expectError(forbidden, 403, "FORBIDDEN");

    const unknown = harness.crypto.randomUuid();
    const missing = await request(harness.app, `/api/v1/disputes/${unknown}`, {
      cookies: buyerSession.cookies,
    });
    await expectError(missing, 404, "NOT_FOUND");
  });

  it("keeps ledger invariants after a mixed set of refund, release, and split resolutions", async () => {
    const refunded = await deliveredOrder("Vélo invariant remboursement");
    harness.setRealNow(refunded.deliveredAt + HOUR_MS);
    const refundDispute = await openDispute(refunded.orderId);

    const released = await deliveredOrder("Vélo invariant versement");
    harness.setRealNow(released.deliveredAt + HOUR_MS);
    const releaseDispute = await openDispute(released.orderId);

    const split = await deliveredOrder("Vélo invariant partage", {
      askAm: 60_001,
      shippingAm: 2_000,
    });
    expect(split.totalAm % 2).toBe(1);
    harness.setRealNow(split.deliveredAt + HOUR_MS);
    const splitDispute = await openDispute(split.orderId);

    const before = ledgerSnapshot();
    const resolveStart = harness.clock.now() + HOUR_MS;

    harness.setRealNow(resolveStart);
    const refundResponse = await resolveDispute(refundDispute.id, {
      resolution: "refund",
      note: "Remboursement intégral.",
    });
    expect(refundResponse.status).toBe(200);

    harness.setRealNow(resolveStart + HOUR_MS);
    const releaseResponse = await resolveDispute(releaseDispute.id, {
      resolution: "release",
      note: "Versement au vendeur.",
    });
    expect(releaseResponse.status).toBe(200);

    harness.setRealNow(resolveStart + 2 * HOUR_MS);
    const splitResponse = await resolveDispute(splitDispute.id, {
      resolution: "split",
      note: "Partage équitable.",
    });
    expect(splitResponse.status).toBe(200);

    expect(expectAllTransactionsBalanced()).toBeGreaterThan(0);
    const ledger = createLedgerService(harness.client);
    expect(ledger.getBalance(PLATFORM_AM_REVENUE)).toBe(before.platformRevenue);
    expect(ledger.getBalance(PLATFORM_AM_ESCROW)).toBe(0);
    expect(feeCreditCount()).toBe(0);

    const buyerBalances = getBalances(harness.client, buyer.id);
    const sellerBalances = getBalances(harness.client, seller.id);
    expect(buyerBalances.mad).toBeGreaterThanOrEqual(0);
    expect(buyerBalances.amAvailable).toBeGreaterThanOrEqual(0);
    expect(buyerBalances.amHeld).toBeGreaterThanOrEqual(0);
    expect(sellerBalances.mad).toBeGreaterThanOrEqual(0);
    expect(sellerBalances.amAvailable).toBeGreaterThanOrEqual(0);
    expect(sellerBalances.amHeld).toBeGreaterThanOrEqual(0);

    const adminSession = createAuthSession(harness, admin);
    const refundedDetail = await getOrderDetail(refunded.orderId, adminSession);
    expect(refundedDetail).toMatchObject({ status: "refunded", escrow_am: 0, completed_at: null });
    expect(refundedDetail.dispute?.status).toBe("resolved_refund");

    const releasedDetail = await getOrderDetail(released.orderId, adminSession);
    expect(releasedDetail).toMatchObject({
      status: "completed",
      escrow_am: 0,
      completed_at: resolveStart + HOUR_MS,
    });
    expect(releasedDetail.dispute?.status).toBe("resolved_release");

    const splitDetail = await getOrderDetail(split.orderId, adminSession);
    expect(splitDetail).toMatchObject({
      status: "split",
      escrow_am: 0,
      completed_at: resolveStart + 2 * HOUR_MS,
    });
    expect(splitDetail.dispute?.status).toBe("resolved_split");

    for (const order of [refunded, released, split]) {
      expect(escrowTransactionsFor("FEE_CREDIT", order.orderId)).toEqual([]);
    }
  });
});
