import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, listings, notifications, offers, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  ADMIN_DEMO_RESET_PATH,
  type AuthSessionCookies,
  type CreateOrderOptions,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  DEFAULT_TEST_REAL_NOW,
  type DemoTimeData,
  expectHttpError,
  HOUR_MS,
  type ListingRow,
  loginAsDemoUser,
  type OfferRow,
  type OrderRow,
  postDemoReset,
  postDemoTime,
  rawDemoTime,
  readDemoClockOffsetMs,
  request,
  type TestHttpApp,
  type UserRow,
  userByEmail,
} from "../helpers/index.js";
import {
  getWalletBalances,
  PLATFORM_AM_ESCROW,
  PLATFORM_AM_REVENUE,
  postBuyAmSetup,
  postOfferHold,
  postUnmatchedPlatformEscrow,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M7-06 demo time travel contract (manager-pinned; PLAN.md §5.7, §10.10;
// docs/API.md §11 `POST /api/v1/admin/demo/time`):
// - POST /api/v1/admin/demo/time ONLY (no alias), chain requireAuth ->
//   requireAdmin -> demoModeGuard (false -> 404 DEMO_DISABLED) ->
//   idempotencyMiddleware endpoint "admin.demo.time" -> handler; CSRF global;
//   NO rate limiting in this task.
// - Body (Effect Schema): {action:"advance",hours?,days?} | {action:"reset"}.
//   Bad/missing action -> 422; advance needs at least one unit, each present
//   unit an integer >=1, hours <=720, days <=30, total delta <=30d else 422.
//   Malformed JSON -> 400 MALFORMED_REQUEST. Failures leave offset unchanged.
// - Advance (ONE transaction): offset += delta, then sweep tasks in order
//   [expireListings, expireOffers, autoCancelUnshippedOrders,
//   autoConfirmOrders, releaseEscrow] at the new now. Reset: offset := 0,
//   same sweep at the real (base) now.
// - Response 200 { data: { now, offset_ms, affected: { listings_expired,
//   offers_expired, orders_auto_cancelled, orders_auto_confirmed,
//   escrow_released } } } where affected is the per-task processed counts:
//   offers_expired aggregates buyer offers + seller counters exactly as
//   expireOffers returns, and listings_expired is the expireListings return.
// - Audit: advance writes DEMO_TIME_ADVANCE (APP/demo, metadata {delta_ms}),
//   reset writes DEMO_TIME_RESET (APP/demo, metadata null), actor = admin.
// - Idempotent replay (same key+payload+admin) returns the stored response
//   without advancing again or writing a second audit row.
//
// Precise factory scenario (BASE = frozen harness realNow; every deadline is
// engineered relative to BASE so nothing is due at BASE and the lazy sweep on
// the advance request itself processes nothing):
//   DUE   listing expires BASE+2d with a PENDING buyer offer expiring
//         BASE+10d. Per M4-07 (sweep.service expireListings then
//         expireOffers in ONE pass): expireListings expires the listing and
//         clamps the offer to min(BASE+10d, BASE+2d+24h) = BASE+3d (its
//         processed count includes that clamp: 1 listing + 1 clamp = 2),
//         then expireOffers in the same pass sees BASE+3d <= newNow and
//         expires the offer (full hold + 2 AM credit). Asserting EXPIRED
//         with expires_at BASE+3d after a jump straight to BASE+7d pins
//         both the clamp and the task order.
//   DUE   PENDING seller counter expires BASE+3d (parent COUNTERED).
//   DUE   FUNDED order ship_by BASE+2d -> auto-cancel + escrow refund.
//   DUE   SHIPPED order auto_confirm BASE+5d -> DELIVERED (its new dispute
//         window BASE+12d is after newNow, so it is NOT also released).
//   DUE   DELIVERED order dispute window BASE+6d -> COMPLETED, escrow to
//         the seller.
//   CTRL  one not-yet-due row of each kind (listing BASE+10d, buyer offer
//         BASE+9d, counter BASE+9d, FUNDED ship_by BASE+10d, SHIPPED
//         auto-confirm BASE+10d, DELIVERED window BASE+10d) on listings /
//         orders whose amounts are ask 50_000 + shipping 3_000 = 53_000.
// Advancing {days:7} must therefore report exactly:
//   listings_expired 2, offers_expired 2, orders_auto_cancelled 1,
//   orders_auto_confirmed 1, escrow_released 1.
//
// Session note: factory sessions expire at mint-now + 7d and loadSession
// rejects expiresAt <= now, so the session minted at BASE is dead at exactly
// BASE+7d. Follow-up calls after a 7-day jump mint a fresh admin session at
// the advanced now (direct DB factory, as elsewhere in the suite).
//
// Idempotency TTL note for the implementer: the shared idempotency
// middleware expires keys by demo-clock now + 24h and deletes expired keys
// at replay time. A {days:1} advance makes the replayed now exactly
// expiresAt, which the current middleware would delete before lookup. The
// pinned replay behaviour (stored response, no second advance) therefore
// needs the demo-time endpoint's idempotency expiry handled on real time.

const BASE = DEFAULT_TEST_REAL_NOW;
const AM = 100;
const ASK_AM = 50_000;
const MIN_OFFER_AM = 25_000;
const SHIPPING_AM = 3_000;
const TOTAL_AM = ASK_AM + SHIPPING_AM;
const OFFER_AMOUNT_AM = 37_500;
const COUNTER_AMOUNT_AM = 38_500;
const HOLD_AM = OFFER_AMOUNT_AM + SHIPPING_AM;

let harness: TestHttpApp;
let admin: UserRow;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  admin = createAdmin(harness.client, { email: "demo-time-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
});

afterEach(() => {
  harness.cleanup();
});

/** Mint a fresh admin session at the harness clock's current now. */
function freshAdminSession(h: TestHttpApp = harness, user: UserRow = admin): AuthSessionCookies {
  return createAuthSession(h, user);
}

async function expectTimeSuccess(
  h: TestHttpApp,
  session: AuthSessionCookies,
  body: unknown,
  idempotencyKey?: string,
): Promise<{ response: Response; parsed: unknown; data: DemoTimeData }> {
  const response = await postDemoTime(h, session, body, idempotencyKey ?? null);
  expect(response.status).toBe(200);
  const parsed: unknown = await response.json();
  expect(Object.keys(parsed as Record<string, unknown>)).toEqual(["data"]);
  const data = (parsed as { data: DemoTimeData }).data;
  expect(Object.keys(data).sort()).toEqual(["affected", "now", "offset_ms"]);
  expect(Object.keys(data.affected).sort()).toEqual([
    "escrow_released",
    "listings_expired",
    "offers_expired",
    "orders_auto_cancelled",
    "orders_auto_confirmed",
  ]);
  return { response, parsed, data };
}

const ZERO_AFFECTED = {
  listings_expired: 0,
  offers_expired: 0,
  orders_auto_cancelled: 0,
  orders_auto_confirmed: 0,
  escrow_released: 0,
} as const;

function readListing(h: TestHttpApp, id: string): ListingRow {
  const row = h.client.db.select().from(listings).where(eq(listings.id, id)).get();
  if (row === undefined) throw new Error(`expected listing ${id} to exist`);
  return row;
}

function readOffer(h: TestHttpApp, id: string): OfferRow {
  const row = h.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) throw new Error(`expected offer ${id} to exist`);
  return row;
}

function readOrder(h: TestHttpApp, id: string): OrderRow {
  const row = h.client.db.select().from(orders).where(eq(orders.id, id)).get();
  if (row === undefined) throw new Error(`expected order ${id} to exist`);
  return row;
}

function notificationCount(h: TestHttpApp, userId: string, type?: string, link?: string): number {
  return h.client.db
    .select()
    .from(notifications)
    .all()
    .filter(
      (row) =>
        row.userId === userId &&
        (type === undefined || row.type === type) &&
        (link === undefined || row.link === link),
    ).length;
}

function orderAuditActions(h: TestHttpApp, orderId: string): string[] {
  return h.client.db
    .select()
    .from(auditLog)
    .all()
    .filter((row) => row.entityType === "ORDER" && row.entityId === orderId)
    .map((row) => row.action);
}

function platformBalances(h: TestHttpApp): { escrow: number; revenue: number } {
  const ledger = createLedgerService(h.client);
  return {
    escrow: ledger.getBalance(PLATFORM_AM_ESCROW),
    revenue: ledger.getBalance(PLATFORM_AM_REVENUE),
  };
}

type AuditItem = {
  id: string;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  created_at: number;
};

type AuditBody = { data: AuditItem[]; page: number; limit: number; total: number };

async function auditForAction(
  h: TestHttpApp,
  session: AuthSessionCookies,
  action: string,
): Promise<{ total: number; items: AuditItem[] }> {
  const response = await request(h.app, `/api/v1/admin/audit?action=${action}&limit=50`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as AuditBody;
  return { total: body.total, items: body.data };
}

// --- factory scenario -------------------------------------------------------

function fundOfferBuyer(h: TestHttpApp, email: string): UserRow {
  const buyer = createKycUser(h.client, { email });
  postWelcomeBonus(h.client, buyer.id, 100_000);
  postBuyAmSetup(h.client, buyer.id, 100_000); // AM available 99_900
  return buyer;
}

function fundOrderBuyer(h: TestHttpApp, email: string): UserRow {
  const buyer = createKycUser(h.client, { email });
  postWelcomeBonus(h.client, buyer.id, 10_000 + AM);
  postBuyAmSetup(h.client, buyer.id, 10_000 + AM); // AM available 10_000
  return buyer;
}

function addScenarioListing(h: TestHttpApp, seller: UserRow, title: string, expiresAt: number) {
  return createListingRow(h.client, {
    seller,
    title,
    now: BASE,
    expiresAt,
    askAm: ASK_AM,
    minOfferAm: MIN_OFFER_AM,
    shippingAm: SHIPPING_AM,
    initialAskAm: ASK_AM,
    priceDropEnabled: 0,
  });
}

function addHeldOffer(
  h: TestHttpApp,
  listing: ListingRow,
  buyer: UserRow,
  expiresAt: number,
): OfferRow {
  const offer = createOffer(h.client, {
    listing,
    buyer,
    amount: OFFER_AMOUNT_AM,
    expiresAt,
    now: BASE,
  });
  postOfferHold(h.client, buyer.id, offer.amountAm + offer.shippingAm);
  return offer;
}

function addOrder(
  h: TestHttpApp,
  seller: UserRow,
  title: string,
  buyer: UserRow,
  options: Omit<CreateOrderOptions, "listing" | "buyer" | "now">,
): OrderRow {
  const listing = addScenarioListing(h, seller, title, BASE + 30 * DAY_MS);
  const order = createOrder(h.client, { listing, buyer, now: BASE, ...options });
  expect(order.totalAm).toBe(TOTAL_AM);
  postUnmatchedPlatformEscrow(h.client, order.totalAm);
  return order;
}

function buildScenario(h: TestHttpApp) {
  const seller = createKycUser(h.client, { email: "demo-time-scenario-seller@example.com" });

  // Due listing + grace-clamped buyer offer.
  const dueListing = addScenarioListing(h, seller, "Annonce échéance proche", BASE + 2 * DAY_MS);
  const graceBuyer = fundOfferBuyer(h, "demo-time-grace-buyer@example.com");
  const graceOffer = addHeldOffer(h, dueListing, graceBuyer, BASE + 10 * DAY_MS);

  // Due seller counter (parent becomes COUNTERED at creation).
  const counterListing = addScenarioListing(
    h,
    seller,
    "Annonce contre-proposition",
    BASE + 10 * DAY_MS,
  );
  const counterBuyer = fundOfferBuyer(h, "demo-time-counter-buyer@example.com");
  const counterParent = addHeldOffer(h, counterListing, counterBuyer, BASE + 10 * DAY_MS);
  const counter = createOffer(h.client, {
    listing: counterListing,
    parentOffer: counterParent,
    amount: COUNTER_AMOUNT_AM,
    expiresAt: BASE + 3 * DAY_MS,
    now: BASE,
  });

  // Not-yet-due listing with a buyer offer and a counter on it.
  const controlListing = addScenarioListing(
    h,
    seller,
    "Annonce témoin lointaine",
    BASE + 10 * DAY_MS,
  );
  const controlOfferBuyer = fundOfferBuyer(h, "demo-time-control-offer@example.com");
  const controlOffer = addHeldOffer(h, controlListing, controlOfferBuyer, BASE + 9 * DAY_MS);
  const controlCounterBuyer = fundOfferBuyer(h, "demo-time-control-counter@example.com");
  const controlParent = addHeldOffer(h, controlListing, controlCounterBuyer, BASE + 10 * DAY_MS);
  const controlCounter = createOffer(h.client, {
    listing: controlListing,
    parentOffer: controlParent,
    amount: COUNTER_AMOUNT_AM,
    expiresAt: BASE + 9 * DAY_MS,
    now: BASE,
  });

  // Due orders.
  const cancelBuyer = fundOrderBuyer(h, "demo-time-cancel-buyer@example.com");
  const cancelOrder = addOrder(h, seller, "Commande sans envoi", cancelBuyer, {
    status: "FUNDED",
    shipByAt: BASE + 2 * DAY_MS,
  });
  const shippedBuyer = fundOrderBuyer(h, "demo-time-shipped-buyer@example.com");
  const shippedOrder = addOrder(h, seller, "Commande expédiée en retard", shippedBuyer, {
    status: "SHIPPED",
    shipByAt: BASE - 6 * DAY_MS,
    shippedAt: BASE - 9 * DAY_MS,
    autoConfirmAt: BASE + 5 * DAY_MS,
  });
  const deliveredBuyer = fundOrderBuyer(h, "demo-time-delivered-buyer@example.com");
  const deliveredOrder = addOrder(h, seller, "Commande livrée échue", deliveredBuyer, {
    status: "DELIVERED",
    shipByAt: BASE - 6 * DAY_MS,
    shippedAt: BASE - 9 * DAY_MS,
    autoConfirmAt: BASE + 5 * DAY_MS,
    deliveredAt: BASE - DAY_MS,
    disputeWindowEndsAt: BASE + 6 * DAY_MS,
  });

  // Not-yet-due order controls.
  const controlFundedBuyer = fundOrderBuyer(h, "demo-time-control-funded@example.com");
  const controlFundedOrder = addOrder(h, seller, "Commande témoin financée", controlFundedBuyer, {
    status: "FUNDED",
    shipByAt: BASE + 10 * DAY_MS,
  });
  const controlShippedBuyer = fundOrderBuyer(h, "demo-time-control-shipped@example.com");
  const controlShippedOrder = addOrder(h, seller, "Commande témoin expédiée", controlShippedBuyer, {
    status: "SHIPPED",
    shipByAt: BASE - DAY_MS,
    shippedAt: BASE - 4 * DAY_MS,
    autoConfirmAt: BASE + 10 * DAY_MS,
  });
  const controlDeliveredBuyer = fundOrderBuyer(h, "demo-time-control-delivered@example.com");
  const controlDeliveredOrder = addOrder(
    h,
    seller,
    "Commande témoin livrée",
    controlDeliveredBuyer,
    {
      status: "DELIVERED",
      shipByAt: BASE - 8 * DAY_MS,
      shippedAt: BASE - 11 * DAY_MS,
      autoConfirmAt: BASE + 3 * DAY_MS,
      deliveredAt: BASE + 3 * DAY_MS,
      disputeWindowEndsAt: BASE + 10 * DAY_MS,
    },
  );

  const users = {
    seller,
    graceBuyer,
    counterBuyer,
    controlOfferBuyer,
    controlCounterBuyer,
    cancelBuyer,
    shippedBuyer,
    deliveredBuyer,
    controlFundedBuyer,
    controlShippedBuyer,
    controlDeliveredBuyer,
  };
  const balancesBefore = Object.fromEntries(
    Object.entries(users).map(([label, user]) => [label, getWalletBalances(h.client, user.id)]),
  ) as Record<keyof typeof users, ReturnType<typeof getWalletBalances>>;
  const controlRowsBefore = {
    controlListing: { ...readListing(h, controlListing.id) },
    counterListing: { ...readListing(h, counterListing.id) },
    controlOffer: { ...readOffer(h, controlOffer.id) },
    controlParent: { ...readOffer(h, controlParent.id) },
    controlCounter: { ...readOffer(h, controlCounter.id) },
    counterParent: { ...readOffer(h, counterParent.id) },
    controlFundedOrder: { ...readOrder(h, controlFundedOrder.id) },
    controlShippedOrder: { ...readOrder(h, controlShippedOrder.id) },
    controlDeliveredOrder: { ...readOrder(h, controlDeliveredOrder.id) },
  };

  return {
    seller,
    graceBuyer,
    counterBuyer,
    controlOfferBuyer,
    controlCounterBuyer,
    cancelBuyer,
    shippedBuyer,
    deliveredBuyer,
    controlFundedBuyer,
    controlShippedBuyer,
    controlDeliveredBuyer,
    dueListing,
    graceOffer,
    counterListing,
    counterParent,
    counter,
    controlListing,
    controlOffer,
    controlParent,
    controlCounter,
    cancelOrder,
    shippedOrder,
    deliveredOrder,
    controlFundedOrder,
    controlShippedOrder,
    controlDeliveredOrder,
    balancesBefore,
    controlRowsBefore,
    platformBefore: platformBalances(h),
    notificationsBefore: countRows(h.client, "notifications"),
  };
}

describe("POST /api/v1/admin/demo/time on a freshly seeded demo", () => {
  it("advances 1 hour with every affected count at zero and one audit row", async () => {
    const h = createTestHttpApp({ env: { DEMO_MODE: "true" } });
    try {
      const bootstrapAdmin = createAdmin(h.client, {
        email: "demo-time-seed-bootstrap@example.com",
      });
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);
      const reset = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expect(reset.status).toBe(200);
      expect(await reset.json()).toEqual({
        data: { users: 9, listings: 20, offers: 16, orders: 7 },
      });

      const seededSession = await loginAsDemoUser(h, "admin@souk.ma");
      const seededAdminId = userByEmail(h.client, "admin@souk.ma").id;
      expect(h.clock.now()).toBe(BASE);
      expect(readDemoClockOffsetMs(h.client)).toBe(0);

      // Precondition snapshot: nothing seeded is due within the next hour, so
      // a 1-hour advance must report zeros rather than processing seed rows.
      const horizon = BASE + HOUR_MS;
      const dueWithinHour = {
        listings: h.client.db
          .select()
          .from(listings)
          .all()
          .filter(
            (row) =>
              (row.status === "ACTIVE" || row.status === "PAUSED") && row.expiresAt <= horizon,
          ).length,
        offers: h.client.db
          .select()
          .from(offers)
          .all()
          .filter((row) => row.status === "PENDING" && row.expiresAt <= horizon).length,
        autoCancel: h.client.db
          .select()
          .from(orders)
          .all()
          .filter((row) => row.status === "FUNDED" && row.shipByAt <= horizon).length,
        autoConfirm: h.client.db
          .select()
          .from(orders)
          .all()
          .filter(
            (row) =>
              row.status === "SHIPPED" &&
              row.autoConfirmAt !== null &&
              row.autoConfirmAt <= horizon,
          ).length,
        release: h.client.db
          .select()
          .from(orders)
          .all()
          .filter(
            (row) =>
              row.status === "DELIVERED" &&
              row.disputeWindowEndsAt !== null &&
              row.disputeWindowEndsAt <= horizon,
          ).length,
      };
      expect(dueWithinHour).toEqual({
        listings: 0,
        offers: 0,
        autoCancel: 0,
        autoConfirm: 0,
        release: 0,
      });

      const { data } = await expectTimeSuccess(h, seededSession, {
        action: "advance",
        hours: 1,
      });
      expect(data).toEqual({
        now: BASE + HOUR_MS,
        offset_ms: HOUR_MS,
        affected: ZERO_AFFECTED,
      });
      expect(readDemoClockOffsetMs(h.client)).toBe(HOUR_MS);

      const audit = await auditForAction(h, seededSession, "DEMO_TIME_ADVANCE");
      expect(audit.total).toBe(1);
      expect(audit.items[0]).toMatchObject({
        actor_id: seededAdminId,
        entity_type: "APP",
        entity_id: "demo",
        metadata: { delta_ms: HOUR_MS },
        created_at: BASE + HOUR_MS,
      });
    } finally {
      h.cleanup();
    }
  }, 60_000);
});

describe("POST /api/v1/admin/demo/time sweep effects", () => {
  it("advances 7 days through every sweep task in order, then a further hour changes nothing", async () => {
    const s = buildScenario(harness);
    const newNow = BASE + 7 * DAY_MS;

    // Setup sanity: engineered amounts, holds, escrow backing, no notifications yet.
    expect(s.graceOffer.amountAm).toBe(OFFER_AMOUNT_AM);
    expect(s.graceOffer.shippingAm).toBe(SHIPPING_AM);
    expect(readDemoClockOffsetMs(harness.client)).toBe(0);
    expect(s.notificationsBefore).toBe(0);
    expect(s.platformBefore.escrow).toBe(6 * TOTAL_AM);
    expect(s.balancesBefore.graceBuyer).toEqual({
      mad: 0,
      amAvailable: 99_900 - HOLD_AM,
      amHeld: HOLD_AM,
    });
    expect(s.balancesBefore.seller.amAvailable).toBe(0);

    const { data } = await expectTimeSuccess(harness, adminSession, {
      action: "advance",
      days: 7,
    });

    // listings_expired is the expireListings task return: the due listing (1)
    // plus the single grace clamp it applied to the pending buyer offer (1).
    expect(data).toEqual({
      now: newNow,
      offset_ms: 7 * DAY_MS,
      affected: {
        listings_expired: 2,
        offers_expired: 2,
        orders_auto_cancelled: 1,
        orders_auto_confirmed: 1,
        escrow_released: 1,
      },
    });
    expect(readDemoClockOffsetMs(harness.client)).toBe(7 * DAY_MS);
    expect(harness.clock.now()).toBe(newNow);

    // Listing + grace-clamp offer: one pass clamped then expired the offer.
    const dueListingAfter = readListing(harness, s.dueListing.id);
    expect(dueListingAfter.status).toBe("EXPIRED");
    expect(dueListingAfter.updatedAt).toBe(newNow);
    const graceOfferAfter = readOffer(harness, s.graceOffer.id);
    expect(graceOfferAfter.status).toBe("EXPIRED");
    expect(graceOfferAfter.expiresAt).toBe(BASE + 2 * DAY_MS + DAY_MS);
    expect(graceOfferAfter.respondedAt).toBe(newNow);

    // Counter expiry on its own window; the parent stays COUNTERED.
    const counterAfter = readOffer(harness, s.counter.id);
    expect(counterAfter.status).toBe("EXPIRED");
    expect(counterAfter.respondedAt).toBe(newNow);
    expect(readOffer(harness, s.counterParent.id)).toEqual(s.controlRowsBefore.counterParent);

    // Orders.
    const cancelAfter = readOrder(harness, s.cancelOrder.id);
    expect(cancelAfter).toMatchObject({
      status: "CANCELLED",
      cancelReason: "SHIP_DEADLINE_MISSED",
      cancelledAt: BASE + 2 * DAY_MS,
    });
    const shippedAfter = readOrder(harness, s.shippedOrder.id);
    expect(shippedAfter).toMatchObject({
      status: "DELIVERED",
      shippedAt: BASE - 9 * DAY_MS,
      deliveredAt: BASE + 5 * DAY_MS,
      autoConfirmAt: BASE + 5 * DAY_MS,
      disputeWindowEndsAt: BASE + 12 * DAY_MS,
      completedAt: null,
    });
    const deliveredAfter = readOrder(harness, s.deliveredOrder.id);
    expect(deliveredAfter).toMatchObject({
      status: "COMPLETED",
      completedAt: BASE + 6 * DAY_MS,
      disputeWindowEndsAt: BASE + 6 * DAY_MS,
    });
    expect(orderAuditActions(harness, s.cancelOrder.id)).toEqual(["ORDER_AUTO_CANCELLED"]);
    expect(orderAuditActions(harness, s.shippedOrder.id)).toEqual(["ORDER_AUTO_CONFIRMED"]);
    expect(orderAuditActions(harness, s.deliveredOrder.id)).toEqual(["ORDER_COMPLETED"]);

    // Controls of every kind are byte-identical.
    expect(readListing(harness, s.controlListing.id)).toEqual(s.controlRowsBefore.controlListing);
    expect(readListing(harness, s.counterListing.id)).toEqual(s.controlRowsBefore.counterListing);
    expect(readOffer(harness, s.controlOffer.id)).toEqual(s.controlRowsBefore.controlOffer);
    expect(readOffer(harness, s.controlCounter.id)).toEqual(s.controlRowsBefore.controlCounter);
    expect(readOffer(harness, s.controlParent.id)).toEqual(s.controlRowsBefore.controlParent);
    expect(readOrder(harness, s.controlFundedOrder.id)).toEqual(
      s.controlRowsBefore.controlFundedOrder,
    );
    expect(readOrder(harness, s.controlShippedOrder.id)).toEqual(
      s.controlRowsBefore.controlShippedOrder,
    );
    expect(readOrder(harness, s.controlDeliveredOrder.id)).toEqual(
      s.controlRowsBefore.controlDeliveredOrder,
    );
    for (const order of [s.controlFundedOrder, s.controlShippedOrder, s.controlDeliveredOrder]) {
      expect(orderAuditActions(harness, order.id)).toEqual([]);
    }

    // Exact money deltas (snapshot before vs after the advance).
    expect(getWalletBalances(harness.client, s.graceBuyer.id)).toEqual({
      mad: 0,
      amAvailable: s.balancesBefore.graceBuyer.amAvailable + HOLD_AM + 2 * AM,
      amHeld: 0,
    });
    expect(getWalletBalances(harness.client, s.counterBuyer.id)).toEqual({
      mad: 0,
      amAvailable: s.balancesBefore.counterBuyer.amAvailable + HOLD_AM + AM,
      amHeld: 0,
    });
    expect(getWalletBalances(harness.client, s.cancelBuyer.id)).toEqual({
      mad: 0,
      amAvailable: s.balancesBefore.cancelBuyer.amAvailable + TOTAL_AM,
      amHeld: 0,
    });
    expect(getWalletBalances(harness.client, s.shippedBuyer.id)).toEqual(
      s.balancesBefore.shippedBuyer,
    );
    expect(getWalletBalances(harness.client, s.deliveredBuyer.id)).toEqual(
      s.balancesBefore.deliveredBuyer,
    );
    expect(getWalletBalances(harness.client, s.seller.id)).toEqual({
      mad: 0,
      amAvailable: s.balancesBefore.seller.amAvailable + TOTAL_AM,
      amHeld: 0,
    });
    expect(getWalletBalances(harness.client, s.controlOfferBuyer.id)).toEqual(
      s.balancesBefore.controlOfferBuyer,
    );
    expect(getWalletBalances(harness.client, s.controlCounterBuyer.id)).toEqual(
      s.balancesBefore.controlCounterBuyer,
    );
    const platformAfter = platformBalances(harness);
    expect(platformAfter.escrow).toBe(s.platformBefore.escrow - 2 * TOTAL_AM);
    expect(platformAfter.revenue).toBe(s.platformBefore.revenue - 3 * AM);

    // Sweep notifications (M7-01 rules): exactly these seven new rows.
    expect(
      notificationCount(harness, s.graceBuyer.id, "OFFER_EXPIRED", `/offres/${s.graceOffer.id}`),
    ).toBe(1);
    expect(
      notificationCount(harness, s.counterBuyer.id, "OFFER_EXPIRED", `/offres/${s.counter.id}`),
    ).toBe(1);
    expect(notificationCount(harness, s.seller.id, "LISTING_EXPIRED", "/vendre/annonces")).toBe(1);
    expect(
      notificationCount(
        harness,
        s.cancelBuyer.id,
        "ORDER_CANCELLED",
        `/commandes/${s.cancelOrder.id}`,
      ),
    ).toBe(1);
    expect(
      notificationCount(harness, s.seller.id, "ORDER_DELIVERED", `/commandes/${s.shippedOrder.id}`),
    ).toBe(1);
    expect(
      notificationCount(
        harness,
        s.deliveredBuyer.id,
        "ORDER_COMPLETED",
        `/commandes/${s.deliveredOrder.id}`,
      ),
    ).toBe(1);
    expect(
      notificationCount(
        harness,
        s.seller.id,
        "ORDER_COMPLETED",
        `/commandes/${s.deliveredOrder.id}`,
      ),
    ).toBe(1);
    expect(notificationCount(harness, s.seller.id)).toBe(3);
    expect(notificationCount(harness, s.controlOfferBuyer.id)).toBe(0);
    expect(notificationCount(harness, s.controlCounterBuyer.id)).toBe(0);
    expect(notificationCount(harness, s.controlFundedBuyer.id)).toBe(0);
    expect(notificationCount(harness, s.controlShippedBuyer.id)).toBe(0);
    expect(notificationCount(harness, s.controlDeliveredBuyer.id)).toBe(0);
    expect(countRows(harness.client, "notifications")).toBe(7);

    // Audit row for the advance itself (fresh session: the BASE session is
    // expired at exactly BASE+7d).
    const freshSession = freshAdminSession();
    const audit = await auditForAction(harness, freshSession, "DEMO_TIME_ADVANCE");
    expect(audit.total).toBe(1);
    expect(audit.items[0]).toMatchObject({
      actor_id: admin.id,
      entity_type: "APP",
      entity_id: "demo",
      metadata: { delta_ms: 7 * DAY_MS },
      created_at: newNow,
    });

    // A second advance one hour later processes nothing and changes no row.
    const rowsAfterFirstAdvance = {
      dueListing: { ...readListing(harness, s.dueListing.id) },
      graceOffer: { ...readOffer(harness, s.graceOffer.id) },
      counter: { ...readOffer(harness, s.counter.id) },
      cancelOrder: { ...readOrder(harness, s.cancelOrder.id) },
      shippedOrder: { ...readOrder(harness, s.shippedOrder.id) },
      deliveredOrder: { ...readOrder(harness, s.deliveredOrder.id) },
      controlFundedOrder: { ...readOrder(harness, s.controlFundedOrder.id) },
    };
    const second = await expectTimeSuccess(harness, freshSession, {
      action: "advance",
      hours: 1,
    });
    expect(second.data).toEqual({
      now: newNow + HOUR_MS,
      offset_ms: 7 * DAY_MS + HOUR_MS,
      affected: ZERO_AFFECTED,
    });
    expect(readDemoClockOffsetMs(harness.client)).toBe(7 * DAY_MS + HOUR_MS);
    expect(readListing(harness, s.dueListing.id)).toEqual(rowsAfterFirstAdvance.dueListing);
    expect(readOffer(harness, s.graceOffer.id)).toEqual(rowsAfterFirstAdvance.graceOffer);
    expect(readOffer(harness, s.counter.id)).toEqual(rowsAfterFirstAdvance.counter);
    expect(readOrder(harness, s.cancelOrder.id)).toEqual(rowsAfterFirstAdvance.cancelOrder);
    expect(readOrder(harness, s.shippedOrder.id)).toEqual(rowsAfterFirstAdvance.shippedOrder);
    expect(readOrder(harness, s.deliveredOrder.id)).toEqual(rowsAfterFirstAdvance.deliveredOrder);
    expect(readOrder(harness, s.controlFundedOrder.id)).toEqual(
      rowsAfterFirstAdvance.controlFundedOrder,
    );
    expect(countRows(harness.client, "notifications")).toBe(7);
  });

  it("accumulates sequential advances from the persisted offset", async () => {
    const first = await expectTimeSuccess(harness, adminSession, {
      action: "advance",
      hours: 1,
    });
    expect(first.data).toEqual({
      now: BASE + HOUR_MS,
      offset_ms: HOUR_MS,
      affected: ZERO_AFFECTED,
    });

    const second = await expectTimeSuccess(harness, adminSession, {
      action: "advance",
      hours: 1,
    });
    expect(second.data).toEqual({
      now: BASE + 2 * HOUR_MS,
      offset_ms: 2 * HOUR_MS,
      affected: ZERO_AFFECTED,
    });
    expect(readDemoClockOffsetMs(harness.client)).toBe(2 * HOUR_MS);
  });

  it("sums combined days and hours into one delta", async () => {
    const { data } = await expectTimeSuccess(harness, adminSession, {
      action: "advance",
      days: 1,
      hours: 2,
    });
    expect(data).toEqual({
      now: BASE + 26 * HOUR_MS,
      offset_ms: 26 * HOUR_MS,
      affected: ZERO_AFFECTED,
    });
    expect(readDemoClockOffsetMs(harness.client)).toBe(26 * HOUR_MS);
  });

  it("resets the offset to zero without resurrecting rows expired during the advance", async () => {
    const s = buildScenario(harness);
    const advanced = await expectTimeSuccess(harness, adminSession, {
      action: "advance",
      days: 7,
    });
    expect(advanced.data.offset_ms).toBe(7 * DAY_MS);
    expect(readListing(harness, s.dueListing.id).status).toBe("EXPIRED");
    expect(readOffer(harness, s.graceOffer.id).status).toBe("EXPIRED");

    // Fresh session at the advanced now (the BASE session expires at +7d).
    const freshSession = freshAdminSession();
    const reset = await expectTimeSuccess(harness, freshSession, { action: "reset" });
    expect(reset.data).toEqual({ now: BASE, offset_ms: 0, affected: ZERO_AFFECTED });
    expect(readDemoClockOffsetMs(harness.client)).toBe(0);
    expect(harness.clock.now()).toBe(BASE);

    // Nothing is resurrected and nothing is double-processed at BASE.
    expect(readListing(harness, s.dueListing.id).status).toBe("EXPIRED");
    const graceAfterReset = readOffer(harness, s.graceOffer.id);
    expect(graceAfterReset.status).toBe("EXPIRED");
    expect(graceAfterReset.expiresAt).toBe(BASE + 2 * DAY_MS + DAY_MS);
    expect(readOffer(harness, s.counter.id).status).toBe("EXPIRED");
    expect(readOrder(harness, s.cancelOrder.id).status).toBe("CANCELLED");
    expect(readOrder(harness, s.shippedOrder.id).status).toBe("DELIVERED");
    expect(readOrder(harness, s.deliveredOrder.id).status).toBe("COMPLETED");
    expect(readListing(harness, s.controlListing.id)).toEqual(s.controlRowsBefore.controlListing);
    expect(readOffer(harness, s.controlOffer.id)).toEqual(s.controlRowsBefore.controlOffer);
    expect(readOrder(harness, s.controlFundedOrder.id)).toEqual(
      s.controlRowsBefore.controlFundedOrder,
    );

    const audit = await auditForAction(harness, freshSession, "DEMO_TIME_RESET");
    expect(audit.total).toBe(1);
    expect(audit.items[0]).toMatchObject({
      actor_id: admin.id,
      entity_type: "APP",
      entity_id: "demo",
      metadata: null,
      created_at: BASE,
    });

    // The next advance accumulates from zero, not from the pre-reset offset.
    const again = await expectTimeSuccess(harness, freshSession, {
      action: "advance",
      hours: 1,
    });
    expect(again.data).toEqual({
      now: BASE + HOUR_MS,
      offset_ms: HOUR_MS,
      affected: ZERO_AFFECTED,
    });
    expect(readListing(harness, s.dueListing.id).status).toBe("EXPIRED");
    expect(readOffer(harness, s.graceOffer.id).status).toBe("EXPIRED");
  });

  it("replays an identical advance under the same key without advancing or auditing twice", async () => {
    const key = harness.crypto.randomUuid();
    const first = await expectTimeSuccess(
      harness,
      adminSession,
      { action: "advance", days: 1 },
      key,
    );
    expect(first.data).toEqual({
      now: BASE + DAY_MS,
      offset_ms: DAY_MS,
      affected: ZERO_AFFECTED,
    });
    const auditAfterFirst = await auditForAction(harness, adminSession, "DEMO_TIME_ADVANCE");
    expect(auditAfterFirst.total).toBe(1);
    expect(readDemoClockOffsetMs(harness.client)).toBe(DAY_MS);

    const replayResponse = await postDemoTime(
      harness,
      adminSession,
      { action: "advance", days: 1 },
      key,
    );
    expect(replayResponse.status).toBe(200);
    const replayParsed: unknown = await replayResponse.json();
    expect(replayParsed).toEqual(first.parsed);
    expect(readDemoClockOffsetMs(harness.client)).toBe(DAY_MS);
    expect(harness.clock.now()).toBe(BASE + DAY_MS);

    const auditAfterReplay = await auditForAction(harness, adminSession, "DEMO_TIME_ADVANCE");
    expect(auditAfterReplay.total).toBe(1);
  });
});

describe("POST /api/v1/admin/demo/time validation", () => {
  const invalidBodies: Array<{ label: string; body: unknown }> = [
    { label: "missing action", body: {} },
    { label: "unknown action", body: { action: "bogus" } },
    { label: "advance without units", body: { action: "advance" } },
    { label: "zero hours", body: { action: "advance", hours: 0 } },
    { label: "negative hours", body: { action: "advance", hours: -1 } },
    { label: "fractional hours", body: { action: "advance", hours: 1.5 } },
    { label: "zero days", body: { action: "advance", days: 0 } },
    { label: "hours above 720", body: { action: "advance", hours: 721 } },
    { label: "days above 30", body: { action: "advance", days: 31 } },
    {
      label: "combined total above 30 days",
      body: { action: "advance", hours: 720, days: 1 },
    },
  ];

  it.each(invalidBodies)(
    "rejects $label with 422 VALIDATION_ERROR and leaves the offset unchanged",
    async ({ body }) => {
      expect(readDemoClockOffsetMs(harness.client)).toBe(0);
      const response = await postDemoTime(harness, adminSession, body);
      await expectHttpError(response, 422, "VALIDATION_ERROR");
      expect(readDemoClockOffsetMs(harness.client)).toBe(0);
      expect(harness.clock.now()).toBe(BASE);
    },
  );

  it("rejects malformed JSON with 400 MALFORMED_REQUEST and leaves the offset unchanged", async () => {
    expect(readDemoClockOffsetMs(harness.client)).toBe(0);
    const response = await rawDemoTime(harness, {
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      idempotencyKey: null,
      raw: "{not-json",
    });
    await expectHttpError(response, 400, "MALFORMED_REQUEST");
    expect(readDemoClockOffsetMs(harness.client)).toBe(0);
    expect(harness.clock.now()).toBe(BASE);
  });
});

describe("POST /api/v1/admin/demo/time with DEMO_MODE=false", () => {
  it("returns 404 DEMO_DISABLED, leaves the offset at zero, and writes no audit row", async () => {
    const h = createTestHttpApp({ env: { DEMO_MODE: "false" } });
    try {
      expect(h.config.demoMode).toBe(false);
      const disabledAdmin = createAdmin(h.client, {
        email: "demo-time-disabled-admin@example.com",
      });
      const session = createAuthSession(h, disabledAdmin);
      expect(readDemoClockOffsetMs(h.client)).toBe(0);

      const response = await postDemoTime(h, session, { action: "advance", hours: 1 });
      await expectHttpError(response, 404, "DEMO_DISABLED");

      expect(readDemoClockOffsetMs(h.client)).toBe(0);
      expect(h.clock.now()).toBe(BASE);
      const timeAudits = h.client.db
        .select()
        .from(auditLog)
        .all()
        .filter((row) => row.action === "DEMO_TIME_ADVANCE" || row.action === "DEMO_TIME_RESET");
      expect(timeAudits).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});
