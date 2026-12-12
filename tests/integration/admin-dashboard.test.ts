import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedDatabase } from "../../src/db/seed.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  type CreateOrderOptions,
  countRows,
  createAdmin,
  createAuthSession,
  createDispute,
  createKycSubmission,
  createListing,
  createOffer,
  createOrder,
  createTestHttpApp,
  createUser,
  DAY_MS,
  HOUR_MS,
  type OrderRow,
  type OrderStatus,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";
import { PLATFORM_AM_REVENUE, SYSTEM_AM, userAccount } from "../helpers/wallet.js";

// M7-02 fixed admin-dashboard contract (manager-pinned, docs/API.md §11):
// - GET /api/v1/admin/dashboard — Admin only (requireAdmin). No query params.
//   Read-only: the GET must not mutate anything.
// - Response 200: { data: { users, sellers, active_listings, offers, orders,
//   gmv_am, fees_am, open_disputes, pending_kyc } } — exact key set, all
//   integers (minor units for *_am).
// - users = count of all rows in users.
// - sellers = count of DISTINCT users having at least one listing (any status).
// - active_listings = listings with status ACTIVE.
// - offers = offers with kind BUYER_OFFER (all statuses). SELLER_COUNTER rows
//   do NOT count.
// - orders = count of all orders (all statuses).
// - gmv_am = sum(item_price_am + shipping_am) over orders in COMPLETED or
//   SPLIT only; 0 when none.
// - fees_am = balance (sum of ledger_entries.amount) of the platform revenue
//   account (owner_type=PLATFORM, owner_id=PLATFORM,
//   kind=PLATFORM_AM_REVENUE, currency=AM); 0 when account/entries absent.
// - open_disputes = disputes with status OPEN.
// - pending_kyc = kyc_submissions with status PENDING.
//
// Tests use the real app, real services, real temporary SQLite, real ledger,
// real sessions/CSRF, and a controlled clock. No domain, service, or database
// mock. Precondition rows are built only through the factories and the real
// ledger service, and the fixture totals are re-checked with direct SQL
// counts before the endpoint is trusted to report them.

const DASHBOARD_PATH = "/api/v1/admin/dashboard";

const DASHBOARD_KEYS = [
  "active_listings",
  "fees_am",
  "gmv_am",
  "offers",
  "open_disputes",
  "orders",
  "pending_kyc",
  "sellers",
  "users",
];

const ORDER_STATUSES: readonly OrderStatus[] = [
  "FUNDED",
  "SHIPPED",
  "DELIVERED",
  "DISPUTED",
  "REFUNDED",
  "CANCELLED",
  "COMPLETED",
  "SPLIT",
];

type DashboardData = {
  users: number;
  sellers: number;
  active_listings: number;
  offers: number;
  orders: number;
  gmv_am: number;
  fees_am: number;
  open_disputes: number;
  pending_kyc: number;
};

const EXPECTED_GMV_AM = 165_000; // COMPLETED 77_000 + SPLIT 88_000 only.
const EXPECTED_FEES_AM = 1_600; // 1_250 + 750 - 400 (negative fee-credit entry).

const EXPECTED_KNOWN: DashboardData = {
  users: 4,
  sellers: 2,
  active_listings: 1,
  offers: 3,
  orders: 8,
  gmv_am: EXPECTED_GMV_AM,
  fees_am: EXPECTED_FEES_AM,
  open_disputes: 1,
  pending_kyc: 1,
};

let harness: TestHttpApp;
let now: number;

beforeEach(() => {
  harness = createTestHttpApp();
  now = harness.clock.now();
  seedDatabase(harness.client);
});

afterEach(() => {
  harness.cleanup();
});

function scalar(sqlText: string): number {
  const row = harness.client.sqlite.prepare(sqlText).get() as { value: number };
  return Number(row.value);
}

async function getDashboardData(session: AuthSessionCookies): Promise<DashboardData> {
  const response = await request(harness.app, DASHBOARD_PATH, { cookies: session.cookies });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: DashboardData };
  expect(Object.keys(body)).toEqual(["data"]);
  expect(Object.keys(body.data).sort()).toEqual(DASHBOARD_KEYS);
  for (const value of Object.values(body.data)) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  return body.data;
}

function snapshotCounts(): Record<string, number> {
  return {
    users: countRows(harness.client, "users"),
    listings: countRows(harness.client, "listings"),
    offers: countRows(harness.client, "offers"),
    orders: countRows(harness.client, "orders"),
    disputes: countRows(harness.client, "disputes"),
    kyc_submissions: countRows(harness.client, "kyc_submissions"),
    ledger_accounts: countRows(harness.client, "ledger_accounts"),
    ledger_transactions: countRows(harness.client, "ledger_transactions"),
    ledger_entries: countRows(harness.client, "ledger_entries"),
    notifications: countRows(harness.client, "notifications"),
    audit_log: countRows(harness.client, "audit_log"),
    email_outbox: countRows(harness.client, "email_outbox"),
  };
}

/**
 * Seed the platform revenue account through the real ledger service (the
 * admin-ledger precondition pattern): two fee incomes and one negative
 * fee-credit entry, netting +1_250 +750 -400 = +1_600 minor units.
 */
function seedPlatformRevenue(buyerId: string): void {
  const ledger = createLedgerService(harness.client);
  ledger.post({
    type: "BUY_AM",
    referenceType: "TEST",
    referenceId: "dashboard-fees-buy-am",
    description: "Frais de test du tableau de bord",
    lines: [
      { account: PLATFORM_AM_REVENUE, amount: 1_250 },
      { account: SYSTEM_AM, amount: -1_250 },
    ],
  });
  ledger.post({
    type: "OFFER_FEE",
    referenceType: "TEST",
    referenceId: "dashboard-fees-offer-fee",
    description: "Frais d'offre de test du tableau de bord",
    lines: [
      { account: PLATFORM_AM_REVENUE, amount: 750 },
      { account: SYSTEM_AM, amount: -750 },
    ],
  });
  ledger.post({
    type: "FEE_CREDIT",
    referenceType: "TEST",
    referenceId: "dashboard-fees-fee-credit",
    description: "Crédit de frais de test du tableau de bord",
    lines: [
      { account: PLATFORM_AM_REVENUE, amount: -400 },
      { account: userAccount(buyerId, "USER_AM_AVAILABLE"), amount: 400 },
    ],
  });
}

type KnownDataset = {
  adminSession: AuthSessionCookies;
  buyer: UserRow;
};

/**
 * Build the known dataset. Every timestamp is anchored to the harness clock
 * and every deadline is in the future relative to it, so the lazy sweep that
 * runs at the start of the dashboard GET has nothing to mutate.
 *
 * Final rows (all asserted with SQL below):
 * - users: admin, seller1, seller2, buyer = 4
 * - listings: seller1 ACTIVE + PAUSED, seller2 REMOVED, plus one SOLD listing
 *   per order (8) = 11 rows; sellers = {seller1, seller2} = 2; ACTIVE = 1
 * - offers: 3 BUYER_OFFER (PENDING, ACCEPTED, and the COUNTERED parent) plus
 *   1 SELLER_COUNTER child that must not count = offers 3
 * - orders: exactly one of each status (FUNDED, SHIPPED, DELIVERED, DISPUTED,
 *   REFUNDED, CANCELLED, COMPLETED, SPLIT) = 8, each with a distinct total;
 *   only COMPLETED (77_000) and SPLIT (88_000) feed GMV
 * - disputes: 1 OPEN (on the DISPUTED order) + 1 RESOLVED_REFUND (on the
 *   REFUNDED order) = open_disputes 1
 * - kyc_submissions: 1 PENDING + 1 APPROVED + 1 REJECTED = pending_kyc 1
 * - fees: no revenue account yet (fees_am 0 until seedPlatformRevenue runs)
 */
function buildKnownDataset(): KnownDataset {
  const admin = createAdmin(harness.client, { email: "dashboard-admin@example.com" });
  const seller1 = createUser(harness.client, { email: "dashboard-seller1@example.com" });
  const seller2 = createUser(harness.client, { email: "dashboard-seller2@example.com" });
  const buyer = createUser(harness.client, { email: "dashboard-buyer@example.com" });

  const activeListing = createListing(harness.client, {
    seller: seller1,
    now,
    status: "ACTIVE",
    askAm: 50_000,
    shippingAm: 3_000,
  });
  createListing(harness.client, {
    seller: seller1,
    now,
    status: "PAUSED",
    askAm: 40_000,
    shippingAm: 2_000,
  });
  createListing(harness.client, {
    seller: seller2,
    now,
    status: "REMOVED",
    askAm: 30_000,
    shippingAm: 1_000,
  });

  // Offers live on the ACTIVE listing and stay sweep-stable (future expiry).
  createOffer(harness.client, {
    listing: activeListing,
    buyer,
    now,
    amount: 35_000,
    status: "PENDING",
  });
  const counterParent = createOffer(harness.client, {
    listing: activeListing,
    buyer,
    now,
    amount: 36_000,
    status: "PENDING",
  });
  createOffer(harness.client, {
    listing: activeListing,
    parentOffer: counterParent,
    now,
    amount: 40_000,
    feeAm: 0,
  });
  createOffer(harness.client, {
    listing: activeListing,
    buyer,
    now,
    amount: 37_000,
    status: "ACCEPTED",
  });

  // One order per status on its own listing (the factory marks it SOLD).
  // No offer is attached, so item price is the listing ask and shipping is
  // the listing shipping fee: COMPLETED 70_000+7_000, SPLIT 80_000+8_000.
  function addOrder(
    status: OrderStatus,
    seller: UserRow,
    askAm: number,
    shippingAm: number,
    overrides: Partial<CreateOrderOptions> = {},
  ): OrderRow {
    const listing = createListing(harness.client, { seller, now, askAm, shippingAm });
    return createOrder(harness.client, {
      listing,
      buyer,
      status,
      now,
      createdAt: now,
      shipByAt: now + 3 * DAY_MS,
      ...overrides,
    });
  }

  addOrder("FUNDED", seller1, 10_000, 1_000);
  addOrder("SHIPPED", seller1, 20_000, 2_000, {
    carrier: "Amana",
    trackingNumber: "TRK-SHIPPED",
    shippedAt: now - HOUR_MS,
    autoConfirmAt: now + 13 * DAY_MS,
  });
  addOrder("DELIVERED", seller2, 30_000, 3_000, {
    carrier: "Amana",
    trackingNumber: "TRK-DELIVERED",
    shippedAt: now - 2 * HOUR_MS,
    deliveredAt: now - HOUR_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  });
  const disputedOrder = addOrder("DISPUTED", seller2, 40_000, 4_000, {
    carrier: "Amana",
    trackingNumber: "TRK-DISPUTED",
    shippedAt: now - 2 * HOUR_MS,
    deliveredAt: now - HOUR_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  });
  const refundedOrder = addOrder("REFUNDED", seller1, 50_000, 5_000);
  addOrder("CANCELLED", seller2, 60_000, 6_000, {
    cancelledAt: now - HOUR_MS,
    cancelReason: "BUYER_CANCELLED",
  });
  addOrder("COMPLETED", seller1, 70_000, 7_000, {
    shippedAt: now - 9 * DAY_MS,
    deliveredAt: now - 8 * DAY_MS,
    disputeWindowEndsAt: now - DAY_MS,
    completedAt: now - DAY_MS,
  });
  addOrder("SPLIT", seller2, 80_000, 8_000, {
    shippedAt: now - 9 * DAY_MS,
    deliveredAt: now - 8 * DAY_MS,
    disputeWindowEndsAt: now - DAY_MS,
    completedAt: now - DAY_MS,
  });

  createDispute(harness.client, {
    order: disputedOrder,
    openedBy: buyer,
    status: "OPEN",
  });
  createDispute(harness.client, {
    order: refundedOrder,
    openedBy: buyer,
    status: "RESOLVED_REFUND",
    resolution: "REFUND",
    resolutionNote: "Article non conforme.",
    resolvedBy: admin,
    resolvedAt: now,
  });

  createKycSubmission(harness.client, { user: buyer, status: "PENDING", createdAt: now });
  createKycSubmission(harness.client, {
    user: seller1,
    status: "APPROVED",
    reviewedBy: admin.id,
    reviewedAt: now,
    createdAt: now,
  });
  createKycSubmission(harness.client, {
    user: seller2,
    status: "REJECTED",
    rejectionReason: "Document illisible.",
    reviewedBy: admin.id,
    reviewedAt: now,
    createdAt: now,
  });

  // Fixture proof, computed straight from the tables with the pinned
  // definitions. If a factory side effect drifts, this fails here instead of
  // masquerading as an endpoint bug.
  expect(scalar("SELECT COUNT(*) AS value FROM users")).toBe(4);
  expect(scalar("SELECT COUNT(*) AS value FROM listings")).toBe(11);
  expect(scalar("SELECT COUNT(DISTINCT seller_id) AS value FROM listings")).toBe(2);
  expect(scalar("SELECT COUNT(*) AS value FROM listings WHERE status = 'ACTIVE'")).toBe(1);
  expect(scalar("SELECT COUNT(*) AS value FROM offers WHERE kind = 'BUYER_OFFER'")).toBe(3);
  expect(scalar("SELECT COUNT(*) AS value FROM offers WHERE kind = 'SELLER_COUNTER'")).toBe(1);
  expect(scalar("SELECT COUNT(*) AS value FROM offers WHERE status = 'PENDING'")).toBe(2);
  expect(scalar("SELECT COUNT(*) AS value FROM orders")).toBe(8);
  for (const status of ORDER_STATUSES) {
    expect(scalar(`SELECT COUNT(*) AS value FROM orders WHERE status = '${status}'`)).toBe(1);
  }
  expect(
    scalar(
      "SELECT COALESCE(SUM(item_price_am + shipping_am), 0) AS value FROM orders WHERE status IN ('COMPLETED', 'SPLIT')",
    ),
  ).toBe(EXPECTED_GMV_AM);
  expect(scalar("SELECT COUNT(*) AS value FROM disputes")).toBe(2);
  expect(scalar("SELECT COUNT(*) AS value FROM disputes WHERE status = 'OPEN'")).toBe(1);
  expect(scalar("SELECT COUNT(*) AS value FROM kyc_submissions")).toBe(3);
  expect(scalar("SELECT COUNT(*) AS value FROM kyc_submissions WHERE status = 'PENDING'")).toBe(1);
  expect(Number(createLedgerService(harness.client).getBalance(PLATFORM_AM_REVENUE))).toBe(0);

  return { adminSession: createAuthSession(harness, admin), buyer };
}

describe("admin dashboard stats", () => {
  it("returns zero counts on a fresh seeded database before any revenue exists", async () => {
    // The only user row is the admin caller itself: the pinned definition
    // counts every row in users, so users is 1 while the other eight fields,
    // fees_am included (no revenue account exists yet), are exactly 0.
    const admin = createAdmin(harness.client, { email: "dashboard-empty-admin@example.com" });
    const adminSession = createAuthSession(harness, admin);

    expect(countRows(harness.client, "categories")).toBe(8);
    expect(countRows(harness.client, "users")).toBe(1);
    expect(countRows(harness.client, "ledger_accounts")).toBe(0);

    const data = await getDashboardData(adminSession);
    expect(data).toEqual({
      users: 1,
      sellers: 0,
      active_listings: 0,
      offers: 0,
      orders: 0,
      gmv_am: 0,
      fees_am: 0,
      open_disputes: 0,
      pending_kyc: 0,
    });
  });

  it("returns exact totals for a known dataset, with GMV counting only COMPLETED and SPLIT and fees netting seeded entries", async () => {
    const dataset = buildKnownDataset();

    // Before seeding, the revenue account does not exist: fees_am is 0 and
    // every other field already reports the full known totals.
    const beforeFees = await getDashboardData(dataset.adminSession);
    expect(beforeFees).toEqual({ ...EXPECTED_KNOWN, fees_am: 0 });

    seedPlatformRevenue(dataset.buyer.id);
    expect(Number(createLedgerService(harness.client).getBalance(PLATFORM_AM_REVENUE))).toBe(
      EXPECTED_FEES_AM,
    );

    const data = await getDashboardData(dataset.adminSession);
    expect(data).toEqual(EXPECTED_KNOWN);
    expect(Object.keys(data).sort()).toEqual(DASHBOARD_KEYS);
    for (const value of Object.values(data)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    // FUNDED 11_000, SHIPPED 22_000, DELIVERED 33_000, DISPUTED 44_000,
    // REFUNDED 55_000 and CANCELLED 66_000 are all excluded from GMV; only
    // COMPLETED 77_000 + SPLIT 88_000 = 165_000 counts, as an exact sum.
    expect(data.gmv_am).toBe(EXPECTED_GMV_AM);
    expect(data.fees_am).toBe(EXPECTED_FEES_AM);
  });

  it("is read-only and repeatable: the GET mutates no relevant table", async () => {
    const dataset = buildKnownDataset();
    seedPlatformRevenue(dataset.buyer.id);

    const before = snapshotCounts();
    const first = await getDashboardData(dataset.adminSession);
    expect(first).toEqual(EXPECTED_KNOWN);
    expect(snapshotCounts()).toEqual(before);

    const second = await getDashboardData(dataset.adminSession);
    expect(second).toEqual(first);
    expect(snapshotCounts()).toEqual(before);
  });
});
