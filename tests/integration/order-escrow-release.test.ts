import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, ledgerTransactions, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createDispute,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  getBalances,
  HOUR_MS,
  type ListingRow,
  ORDER_TIMELINE_EVENT_KEYS,
  type OrderDetail,
  type OrderRow,
  type OrderStatus,
  request,
  type TestHttpApp,
  type UserRow,
  unwrapOrderDetail,
} from "../helpers/index.js";
import {
  ledgerLinesForTransaction,
  PLATFORM_AM_ESCROW,
  PLATFORM_AM_REVENUE,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M6-04 escrow release contract (manager-pinned, PLAN.md §5.5, §5.7, §6.4, D-13;
// docs/API.md §8):
// - The request-start sweep releases a DELIVERED order when
//   dispute_window_ends_at <= now and there is no OPEN dispute: one balanced
//   ESCROW_RELEASE (PLATFORM_AM_ESCROW -total_am, seller USER_AM_AVAILABLE
//   +total_am, reference type ORDER and the order ID), status COMPLETED,
//   completed_at = dispute_window_ends_at, updated_at = sweep time, and an
//   ORDER_COMPLETED audit event with a null actor at sweep time. The fee is unchanged.
// - Nothing is released before the window ends, for DISPUTED or any other status, or
//   while an OPEN dispute exists. The sweep is idempotent across requests.
// - The sweep order is auto-cancel (FUNDED), auto-confirm (SHIPPED), then release
//   (DELIVERED), so one late request can auto-confirm and release in the same run.
// - Notifications are out of scope (M7-01).
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. The manual DELIVERED path, the SHIPPED path, and
// every escrow balance come from the real Buy Now, ship, and confirm routes. Factory
// orders and disputes are preconditions only for forbidden-status and open-dispute
// cases; the release behavior itself always runs through the real request-start sweep.
// No domain, service, or database mock.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const BUYER_FUNDS = 200_000;
const DISPUTE_WINDOW_MS = 7 * DAY_MS;
const AUTO_CONFIRM_AFTER_MS = 14 * DAY_MS;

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

type FundedOrder = {
  orderId: string;
  listingId: string;
  fundedAt: number;
  shipByAt: number;
  totalAm: number;
  feeAm: number;
};

type ShippedOrder = FundedOrder & {
  shippedAt: number;
  autoConfirmAt: number;
};

type DeliveredOrder = ShippedOrder & {
  deliveredAt: number;
  disputeWindowEndsAt: number;
};

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "order-escrow-release-seller@example.com",
  });
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-escrow-release-buyer@example.com",
  });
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

function orderAuditEvents(orderId: string): Array<typeof auditLog.$inferSelect> {
  return harness.client.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "ORDER"), eq(auditLog.entityId, orderId)))
    .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
    .all();
}

function escrowReleases(): Array<typeof ledgerTransactions.$inferSelect> {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "ESCROW_RELEASE"))
    .all();
}

function escrowReleasesFor(orderId: string): Array<typeof ledgerTransactions.$inferSelect> {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(
      and(
        eq(ledgerTransactions.type, "ESCROW_RELEASE"),
        eq(ledgerTransactions.referenceType, "ORDER"),
        eq(ledgerTransactions.referenceId, orderId),
      ),
    )
    .all();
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

function expectSingleEscrowRelease(orderId: string, sellerId: string, totalAm: number): void {
  const releases = escrowReleasesFor(orderId);
  expect(releases).toHaveLength(1);
  const release = releases[0];
  if (release === undefined) {
    throw new Error(`expected one ESCROW_RELEASE for order ${orderId}`);
  }
  expect(release.type).toBe("ESCROW_RELEASE");
  expect(release.referenceType).toBe("ORDER");
  expect(release.referenceId).toBe(orderId);

  const lines = ledgerLinesForTransaction(harness.client, release.id).map((line) => ({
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
        ownerId: sellerId,
        accountKind: "USER_AM_AVAILABLE",
        currency: "AM",
        amount: totalAm,
      },
    ]),
  );
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

function completedEvents(orderId: string): Array<typeof auditLog.$inferSelect> {
  return orderAuditEvents(orderId).filter((event) => event.action === "ORDER_COMPLETED");
}

function expectNoRelease(orderId: string): void {
  expect(escrowReleasesFor(orderId)).toEqual([]);
  expect(completedEvents(orderId)).toEqual([]);
}

async function buyNowOrder(title: string): Promise<FundedOrder> {
  const listing = addListing({ title });
  const fundedAt = harness.clock.now();
  const session = createAuthSession(harness, buyer);
  const response = await request(harness.app, `/api/v1/listings/${listing.id}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as {
    data: {
      order: { id: string; ship_by_at: number; total_am: number; fee_am: number };
    };
  };
  return {
    orderId: body.data.order.id,
    listingId: listing.id,
    fundedAt,
    shipByAt: body.data.order.ship_by_at,
    totalAm: body.data.order.total_am,
    feeAm: body.data.order.fee_am,
  };
}

async function shipOrder(orderId: string, session: AuthSessionCookies): Promise<Response> {
  return request(harness.app, `/api/v1/orders/${orderId}/ship`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { carrier: "Amana", tracking_number: `TRK-${orderId}` },
  });
}

async function confirmDelivery(orderId: string, session: AuthSessionCookies): Promise<Response> {
  return request(harness.app, `/api/v1/orders/${orderId}/confirm-delivery`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
  });
}

async function getOrderDetail(session: AuthSessionCookies, orderId: string): Promise<OrderDetail> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return unwrapOrderDetail(await response.json());
}

async function shippedOrder(title: string): Promise<ShippedOrder> {
  const funded = await buyNowOrder(title);
  const shippedAt = funded.fundedAt + HOUR_MS;
  harness.setRealNow(shippedAt);
  const session = createAuthSession(harness, seller);
  const response = await shipOrder(funded.orderId, session);
  expect(response.status).toBe(200);
  const detail = unwrapOrderDetail(await response.json());
  if (detail.auto_confirm_at === null) {
    throw new Error("expected auto_confirm_at after shipping");
  }
  return {
    ...funded,
    shippedAt,
    autoConfirmAt: detail.auto_confirm_at,
  };
}

async function deliveredOrder(title: string): Promise<DeliveredOrder> {
  const shipped = await shippedOrder(title);
  const deliveredAt = shipped.shippedAt + HOUR_MS;
  harness.setRealNow(deliveredAt);
  const session = createAuthSession(harness, buyer);
  const response = await confirmDelivery(shipped.orderId, session);
  expect(response.status).toBe(200);
  const detail = unwrapOrderDetail(await response.json());
  if (detail.dispute_window_ends_at === null) {
    throw new Error("expected dispute_window_ends_at after delivery");
  }
  expect(detail.delivered_at).toBe(deliveredAt);
  return {
    ...shipped,
    deliveredAt,
    disputeWindowEndsAt: detail.dispute_window_ends_at,
  };
}

/**
 * docs/API.md §8 only pins the order timeline as oldest-first. Events written in the
 * same sweep share `at`, and audit ids are random UUIDs, so the relative order of
 * same-timestamp events is unspecified and must not be asserted.
 */
function normalizeTimelineTies(detail: OrderDetail): OrderDetail {
  const timeline = [...detail.timeline];
  let start = 0;
  while (start < timeline.length) {
    let end = start + 1;
    while (end < timeline.length && timeline[end]?.at === timeline[start]?.at) {
      end += 1;
    }
    if (end - start > 1) {
      const group = timeline
        .slice(start, end)
        .sort((left, right) => left.type.localeCompare(right.type));
      timeline.splice(start, group.length, ...group);
    }
    start = end;
  }
  return { ...detail, timeline };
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

function createPreconditionOrder(status: OrderStatus, now: number, title: string): OrderRow {
  return createOrder(harness.client, {
    listing: addListing({ title }),
    buyer,
    status,
    now,
    createdAt: now,
    shipByAt: now + 3 * DAY_MS,
    disputeWindowEndsAt: now - DAY_MS,
    ...(status === "SHIPPED"
      ? {
          shippedAt: now - HOUR_MS,
          autoConfirmAt: now + AUTO_CONFIRM_AFTER_MS,
        }
      : {}),
    ...(status === "COMPLETED" ? { completedAt: now - 8 * DAY_MS } : {}),
    ...(status === "CANCELLED"
      ? { cancelledAt: now - 8 * DAY_MS, cancelReason: "BUYER_CANCELLED" }
      : {}),
  });
}

describe("early release guard", () => {
  it("keeps escrow held and writes nothing 1 ms before the dispute window ends", async () => {
    const delivered = await deliveredOrder("Vélo fenêtre encore ouverte");
    harness.setRealNow(delivered.disputeWindowEndsAt - 1);
    const session = createAuthSession(harness, buyer);

    const orderBefore = readOrder(delivered.orderId);
    const ledgerBefore = ledgerSnapshot();
    const auditBefore = countRows(harness.client, "audit_log");

    const detail = await getOrderDetail(session, delivered.orderId);

    expect(detail).toMatchObject({
      id: delivered.orderId,
      status: "delivered",
      total_am: delivered.totalAm,
      fee_am: delivered.feeAm,
      escrow_am: delivered.totalAm,
      delivered_at: delivered.deliveredAt,
      dispute_window_ends_at: delivered.disputeWindowEndsAt,
      completed_at: null,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: delivered.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: delivered.shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: delivered.deliveredAt, actorId: buyer.id },
    ]);

    expect(readOrder(delivered.orderId)).toEqual(orderBefore);
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
    expectNoRelease(delivered.orderId);
    expect(ledgerSnapshot()).toEqual(ledgerBefore);
    expect(delivered.shippedAt).toBeLessThan(delivered.deliveredAt);
  });
});

describe("release at the dispute-window boundary", () => {
  it("completes at exactly dispute_window_ends_at on the manual-delivery path, then stays idempotent", async () => {
    const delivered = await deliveredOrder("Vélo libération manuelle");
    const windowEnd = delivered.disputeWindowEndsAt;

    // 1 ms before the window end, nothing moves.
    harness.setRealNow(windowEnd - 1);
    const earlySession = createAuthSession(harness, buyer);
    const earlyLedger = ledgerSnapshot();
    const earlyDetail = await getOrderDetail(earlySession, delivered.orderId);
    expect(earlyDetail.status).toBe("delivered");
    expect(earlyDetail.completed_at).toBeNull();
    expectNoRelease(delivered.orderId);
    expect(ledgerSnapshot()).toEqual(earlyLedger);

    // Exactly at the window end, the manual path completes the order.
    harness.setRealNow(windowEnd);
    const session = createAuthSession(harness, buyer);
    const before = ledgerSnapshot();

    const detail = await getOrderDetail(session, delivered.orderId);

    expect(detail).toMatchObject({
      id: delivered.orderId,
      status: "completed",
      total_am: delivered.totalAm,
      fee_am: delivered.feeAm,
      escrow_am: 0,
      delivered_at: delivered.deliveredAt,
      dispute_window_ends_at: windowEnd,
      completed_at: windowEnd,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: delivered.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: delivered.shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: delivered.deliveredAt, actorId: buyer.id },
      { type: "ORDER_COMPLETED", at: windowEnd, actorId: null },
    ]);

    const stored = readOrder(delivered.orderId);
    expect(stored).toMatchObject({
      status: "COMPLETED",
      completedAt: windowEnd,
      updatedAt: windowEnd,
      feeAm: delivered.feeAm,
    });

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + 1);
    expect(after.entries).toBe(before.entries + 2);
    expect(after.seller).toEqual({
      ...before.seller,
      amAvailable: before.seller.amAvailable + delivered.totalAm,
    });
    expect(after.buyer).toEqual(before.buyer);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
    expectSingleEscrowRelease(delivered.orderId, seller.id, delivered.totalAm);
    expect(feeCreditCount()).toBe(0);
    expect(completedEvents(delivered.orderId)).toHaveLength(1);

    // A second sweep after the deadline must not release again.
    harness.advanceClockMs(DAY_MS);
    const laterSession = createAuthSession(harness, buyer);
    const storedBefore = readOrder(delivered.orderId);
    const ledgerAfterRelease = ledgerSnapshot();

    const laterDetail = await getOrderDetail(laterSession, delivered.orderId);

    expect(laterDetail).toEqual(detail);
    expect(readOrder(delivered.orderId)).toEqual(storedBefore);
    expect(ledgerSnapshot()).toEqual(ledgerAfterRelease);
    expect(escrowReleasesFor(delivered.orderId)).toHaveLength(1);
    expect(completedEvents(delivered.orderId)).toHaveLength(1);
  });
});

describe("late release", () => {
  it("uses dispute_window_ends_at for completed_at and sweep time for the ORDER_COMPLETED audit", async () => {
    const delivered = await deliveredOrder("Vélo libération tardive");
    const windowEnd = delivered.disputeWindowEndsAt;
    const sweepAt = windowEnd + 3 * DAY_MS;
    harness.setRealNow(sweepAt);
    const session = createAuthSession(harness, buyer);
    const before = ledgerSnapshot();

    const detail = await getOrderDetail(session, delivered.orderId);

    expect(detail).toMatchObject({
      status: "completed",
      delivered_at: delivered.deliveredAt,
      dispute_window_ends_at: windowEnd,
      completed_at: windowEnd,
      escrow_am: 0,
    });
    expectTimeline(detail, [
      { type: "ORDER_FUNDED", at: delivered.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: delivered.shippedAt, actorId: seller.id },
      { type: "ORDER_DELIVERED", at: delivered.deliveredAt, actorId: buyer.id },
      { type: "ORDER_COMPLETED", at: sweepAt, actorId: null },
    ]);

    const stored = readOrder(delivered.orderId);
    expect(stored).toMatchObject({
      status: "COMPLETED",
      completedAt: windowEnd,
      updatedAt: sweepAt,
    });

    const after = ledgerSnapshot();
    expect(after.platformEscrow).toBe(before.platformEscrow - delivered.totalAm);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + delivered.totalAm);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expectSingleEscrowRelease(delivered.orderId, seller.id, delivered.totalAm);
  });
});

describe("late auto-confirm followed by release in one sweep", () => {
  it("auto-confirms at auto_confirm_at, releases at auto_confirm_at + 7 days, and orders the timeline", async () => {
    const shipped = await shippedOrder("Vélo auto-confirmation puis libération");
    const windowEnd = shipped.autoConfirmAt + DISPUTE_WINDOW_MS;
    const sweepAt = windowEnd + HOUR_MS;
    harness.setRealNow(sweepAt);
    const session = createAuthSession(harness, buyer);
    const before = ledgerSnapshot();

    const detail = await getOrderDetail(session, shipped.orderId);

    expect(detail).toMatchObject({
      id: shipped.orderId,
      status: "completed",
      total_am: shipped.totalAm,
      fee_am: shipped.feeAm,
      shipped_at: shipped.shippedAt,
      delivered_at: shipped.autoConfirmAt,
      auto_confirm_at: shipped.autoConfirmAt,
      dispute_window_ends_at: windowEnd,
      completed_at: windowEnd,
      escrow_am: 0,
    });
    expectTimeline(normalizeTimelineTies(detail), [
      { type: "ORDER_FUNDED", at: shipped.fundedAt, actorId: buyer.id },
      { type: "ORDER_SHIPPED", at: shipped.shippedAt, actorId: seller.id },
      { type: "ORDER_AUTO_CONFIRMED", at: sweepAt, actorId: null },
      { type: "ORDER_COMPLETED", at: sweepAt, actorId: null },
    ]);

    const stored = readOrder(shipped.orderId);
    expect(stored).toMatchObject({
      status: "COMPLETED",
      deliveredAt: shipped.autoConfirmAt,
      disputeWindowEndsAt: windowEnd,
      completedAt: windowEnd,
      updatedAt: sweepAt,
    });
    expect(
      orderAuditEvents(shipped.orderId).filter((event) => event.action === "ORDER_AUTO_CONFIRMED"),
    ).toHaveLength(1);
    expect(completedEvents(shipped.orderId)).toHaveLength(1);

    const after = ledgerSnapshot();
    expect(after.platformEscrow).toBe(before.platformEscrow - shipped.totalAm);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + shipped.totalAm);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expectSingleEscrowRelease(shipped.orderId, seller.id, shipped.totalAm);
    expect(escrowRefunds()).toEqual([]);
    expect(feeCreditCount()).toBe(0);
  });
});

describe("no release while disputed or while a dispute is open", () => {
  it("leaves a DISPUTED order and its escrow untouched when the window has passed", async () => {
    const delivered = await deliveredOrder("Vélo litige ouvert");
    const windowEnd = delivered.disputeWindowEndsAt;
    harness.client.db
      .update(orders)
      .set({ status: "DISPUTED", updatedAt: delivered.deliveredAt })
      .where(eq(orders.id, delivered.orderId))
      .run();
    createDispute(harness.client, {
      order: delivered.orderId,
      openedBy: buyer,
      createdAt: delivered.deliveredAt,
    });

    const sweepAt = windowEnd + DAY_MS;
    harness.setRealNow(sweepAt);
    const session = createAuthSession(harness, buyer);
    const before = {
      order: readOrder(delivered.orderId),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
      releases: escrowReleases().length,
    };

    const detail = await getOrderDetail(session, delivered.orderId);

    expect(detail).toMatchObject({
      status: "disputed",
      escrow_am: delivered.totalAm,
      completed_at: null,
      dispute_window_ends_at: windowEnd,
    });
    expect(detail.dispute).not.toBeNull();
    expect(detail.dispute?.status).toBe("open");

    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
    expect(escrowReleases()).toHaveLength(before.releases);
    expectNoRelease(delivered.orderId);
  });

  it("does not release a DELIVERED order that still has an OPEN dispute row", async () => {
    const delivered = await deliveredOrder("Vélo livré litige ouvert");
    const windowEnd = delivered.disputeWindowEndsAt;
    createDispute(harness.client, {
      order: delivered.orderId,
      openedBy: buyer,
      createdAt: delivered.deliveredAt + HOUR_MS,
    });

    const sweepAt = windowEnd + DAY_MS;
    harness.setRealNow(sweepAt);
    const session = createAuthSession(harness, buyer);
    const before = {
      order: readOrder(delivered.orderId),
      audit: countRows(harness.client, "audit_log"),
      ledger: ledgerSnapshot(),
      releases: escrowReleases().length,
    };

    const detail = await getOrderDetail(session, delivered.orderId);

    expect(detail).toMatchObject({
      status: "delivered",
      escrow_am: delivered.totalAm,
      completed_at: null,
      dispute_window_ends_at: windowEnd,
    });
    expect(detail.dispute?.status).toBe("open");

    expect(readOrder(delivered.orderId)).toEqual(before.order);
    expect(countRows(harness.client, "audit_log")).toBe(before.audit);
    expect(ledgerSnapshot()).toEqual(before.ledger);
    expect(escrowReleases()).toHaveLength(before.releases);
    expectNoRelease(delivered.orderId);
  });
});

describe("other order statuses", () => {
  it.each(["FUNDED", "SHIPPED", "CANCELLED", "REFUNDED", "SPLIT", "COMPLETED"] as const)(
    "does not release a %s order with a past dispute window",
    async (status) => {
      const now = harness.clock.now();
      const order = createPreconditionOrder(status, now, `Commande précondition ${status}`);
      const sweepAt = now + HOUR_MS;
      harness.setRealNow(sweepAt);
      const session = createAuthSession(harness, buyer);
      const before = {
        order: readOrder(order.id),
        audit: countRows(harness.client, "audit_log"),
        ledger: ledgerSnapshot(),
        releases: escrowReleases().length,
      };

      await getOrderDetail(session, order.id);

      expect(readOrder(order.id)).toEqual(before.order);
      expect(countRows(harness.client, "audit_log")).toBe(before.audit);
      expect(ledgerSnapshot()).toEqual(before.ledger);
      expect(escrowReleases()).toHaveLength(before.releases);
      expectNoRelease(order.id);
    },
  );
});

describe("release ledger invariants", () => {
  it("releases several orders exactly once each in a single sweep", async () => {
    const delivered = [
      await deliveredOrder("Vélo lot 1"),
      await deliveredOrder("Vélo lot 2"),
      await deliveredOrder("Vélo lot 3"),
    ];
    const latestWindowEnd = Math.max(...delivered.map((order) => order.disputeWindowEndsAt));
    const sweepAt = latestWindowEnd + HOUR_MS;
    harness.setRealNow(sweepAt);
    const session = createAuthSession(harness, buyer);
    const before = ledgerSnapshot();
    const totalReleased = delivered.reduce((sum, order) => sum + order.totalAm, 0);

    const firstOrder = delivered[0];
    if (firstOrder === undefined) {
      throw new Error("expected at least one delivered order");
    }
    const secondOrder = delivered[1];
    if (secondOrder === undefined) {
      throw new Error("expected a second delivered order");
    }

    // One request runs the sweep for every due order.
    const detail = await getOrderDetail(session, firstOrder.orderId);
    expect(detail.status).toBe("completed");

    const after = ledgerSnapshot();
    expect(after.transactions).toBe(before.transactions + delivered.length);
    expect(after.entries).toBe(before.entries + delivered.length * 2);
    expect(after.platformEscrow).toBe(0);
    expect(after.platformEscrow).toBeGreaterThanOrEqual(0);
    expect(after.seller.amAvailable).toBe(before.seller.amAvailable + totalReleased);
    expect(after.buyer).toEqual(before.buyer);
    expect(after.platformRevenue).toBe(before.platformRevenue);
    expect(feeCreditCount()).toBe(0);
    expect(escrowRefunds()).toEqual([]);

    for (const order of delivered) {
      const stored = readOrder(order.orderId);
      expect(stored).toMatchObject({
        status: "COMPLETED",
        completedAt: order.disputeWindowEndsAt,
        updatedAt: sweepAt,
        feeAm: order.feeAm,
      });
      expectSingleEscrowRelease(order.orderId, seller.id, order.totalAm);
      expect(completedEvents(order.orderId)).toHaveLength(1);
    }
    expect(escrowReleases()).toHaveLength(delivered.length);

    // A later request sweeps again but releases nothing more.
    harness.advanceClockMs(2 * DAY_MS);
    const laterSession = createAuthSession(harness, buyer);
    const rowsBefore = delivered.map((order) => readOrder(order.orderId));
    const ledgerAfterRelease = ledgerSnapshot();

    await getOrderDetail(laterSession, secondOrder.orderId);

    delivered.forEach((order, index) => {
      expect(readOrder(order.orderId)).toEqual(rowsBefore[index]);
      expect(escrowReleasesFor(order.orderId)).toHaveLength(1);
      expect(completedEvents(order.orderId)).toHaveLength(1);
    });
    expect(escrowReleases()).toHaveLength(delivered.length);
    expect(ledgerSnapshot()).toEqual(ledgerAfterRelease);
  });
});
