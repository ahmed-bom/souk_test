import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appSettings,
  auditLog,
  categories,
  disputes,
  emailTokens,
  kycSubmissions,
  listingImages,
  listings,
  notifications,
  offers,
  orders,
  reviews,
  users,
} from "../../src/db/schema.js";
import { LISTING_CITIES } from "../../src/domain/listing.js";
import {
  ADMIN_DEMO_RESET_PATH,
  ALIAS_DEMO_RESET_PATH,
  anonCsrfPost,
  countRows,
  createAdmin,
  createAuthSession,
  createListing as createListingRow,
  createTestHttpApp,
  createUser,
  DAY_MS,
  DEMO_PASSWORD,
  DEMO_RESET_PATHS,
  type DemoResetBody,
  expectHttpError,
  getOutbox,
  loginAsDemoUser,
  loginResponse,
  postDemoReset,
  request,
  type TestHttpApp,
  tokenFromLink,
  type UserRow,
  userByEmail,
} from "../helpers/index.js";
import { getWalletBalances } from "../helpers/wallet.js";

// M7-05 demo reset and seed contract (manager-pinned dataset; docs/API.md
// §11-12, docs/DEMO.md §1-2, §5-8, PLAN.md §10.10):
// - POST /api/v1/admin/demo/reset and its alias POST /api/v1/demo/reset are
//   Admin + DEMO_MODE=true only, CSRF-protected, and require a UUID
//   Idempotency-Key (authz/CSRF/key failures live in
//   tests/security/demo-reset-authz.test.ts). DEMO_MODE=false -> 404
//   DEMO_DISABLED with the database untouched.
// - Success is exactly 200 { data: { users: 9, listings: 20, offers: 16,
//   orders: 7 } }. The wipe destroys every session (including the caller's),
//   reruns the migrations (schema intact), clears the demo clock offset, and
//   leaves exactly one DEMO_RESET audit row (actor = seeded admin,
//   APP/demo, metadata null). The idempotency reservation row is wiped too,
//   so post-wipe completion is a safe no-op.
// - The seeded dataset is the manager-pinned one: 9 users (8 verified +
//   KYC-approved DEMO.md accounts + unverified/pending hamza), exact final
//   wallet balances, platform fees_am exactly 7400, 20 listings with the 7
//   named ACTIVE listings exact, 16 offers, 7 orders with lifecycle audit
//   rows, KYC submissions/documents, and notify()-style notifications with
//   mirrored outbox rows plus working verification/reset token e-mails.
//   Seeded timestamps anchor to the frozen harness clock, so assertions use
//   relative properties (expiry deltas, past/future vs now), never absolutes.
//
// Pinned inconsistencies in the manager brief, resolved to the only
// self-consistent reading (flagged to the manager in the test report):
// "ACTIVE 11" plus SOLD 7/PAUSED 1/EXPIRED 1/REMOVED 1 sums to 21, not the
// pinned total of 20 (response counts, "13 invented" others). ACTIVE is
// therefore pinned at 10 (7 named + 3 invented) — manager CONFIRMED. The fee
// decomposition (20x200 listing fees + 13x200 buyer-offer fees + 100 BuyNow
// fee + 7x100 conversion fees, zero seeded fee credits) sums to 7400; the
// brief's earlier fee observable was a manager arithmetic error, corrected
// by adjudication to fees_am = 7400 and asserted exactly here.
// The brief also pins both a KYC_SUBMITTED notification for hamza and zero
// notifications for hamza; the real submit flow notifies the submitter, so
// hamza is pinned to KYC_SUBMITTED as his only notification type instead.
//
// Tests use the real Hono app, real services, a real temporary SQLite
// database, a real temporary upload directory, and the injected clock. The
// only test double touched is the rate-limiter reset allowed by
// docs/TESTING.md. Read-only assertions share one beforeAll reset; every
// mutating test (marker wipe, determinism, alias, token consumption,
// demo-off guard) runs on its own harness so no test depends on order.

const PRODUCTS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "public",
  "img",
  "products",
);

const EXPECTED_SCHEMA_TABLES = [
  "__drizzle_migrations",
  "app_settings",
  "audit_log",
  "categories",
  "disputes",
  "email_outbox",
  "email_tokens",
  "idempotency_keys",
  "kyc_submissions",
  "ledger_accounts",
  "ledger_entries",
  "ledger_transactions",
  "listing_images",
  "listings",
  "notifications",
  "offers",
  "orders",
  "reviews",
  "sessions",
  "users",
].sort();

const SEEDED_USERS: Array<{
  email: string;
  name: string;
  role: "ADMIN" | "USER";
  verified: boolean;
  kycStatus: string;
  mad: number;
  amAvailable: number;
}> = [
  {
    email: "admin@souk.ma",
    name: "Admin Souk",
    role: "ADMIN",
    verified: true,
    kycStatus: "APPROVED",
    mad: 0,
    amAvailable: 0,
  },
  {
    email: "amina@souk.ma",
    name: "Amina El Fassi",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 500_000,
    amAvailable: 100_000,
  },
  {
    email: "youssef@souk.ma",
    name: "Youssef Bennani",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 400_000,
    amAvailable: 80_000,
  },
  {
    email: "salma@souk.ma",
    name: "Salma Ait Ali",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 600_000,
    amAvailable: 150_000,
  },
  {
    email: "karim@souk.ma",
    name: "Karim Haddad",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 2_000_000,
    amAvailable: 200_000,
  },
  {
    email: "fatima@souk.ma",
    name: "Fatima Zahra",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 1_500_000,
    amAvailable: 120_000,
  },
  {
    email: "mehdi@souk.ma",
    name: "Mehdi Alaoui",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 1_000_000,
    amAvailable: 80_000,
  },
  {
    email: "nadia@souk.ma",
    name: "Nadia Berrada",
    role: "USER",
    verified: true,
    kycStatus: "APPROVED",
    mad: 2_500_000,
    amAvailable: 300_000,
  },
  {
    email: "hamza@souk.ma",
    name: "Hamza Idrissi",
    role: "USER",
    verified: false,
    kycStatus: "PENDING",
    mad: 0,
    amAvailable: 0,
  },
];

const NAMED_LISTINGS: Array<{
  title: string;
  sellerEmail: string;
  city: string;
  askAm: number;
  initialAskAm: number;
  minOfferAm: number;
  shippingAm: number;
  priceDropEnabled: boolean;
  offerCount?: number;
  photo: string;
}> = [
  {
    title: "Casque Bluetooth à réduction de bruit",
    sellerEmail: "amina@souk.ma",
    city: "Casablanca",
    askAm: 44_800,
    initialAskAm: 45_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    priceDropEnabled: true,
    offerCount: 2,
    photo: "casque-bluetooth.webp",
  },
  {
    title: "Montre connectée sport GPS",
    sellerEmail: "youssef@souk.ma",
    city: "Rabat",
    askAm: 90_000,
    initialAskAm: 90_000,
    minOfferAm: 50_000,
    shippingAm: 4_000,
    priceDropEnabled: false,
    photo: "montre-connectee.webp",
  },
  {
    title: "Tapis berbère fait main 200x300",
    sellerEmail: "salma@souk.ma",
    city: "Marrakech",
    askAm: 120_000,
    initialAskAm: 120_000,
    minOfferAm: 80_000,
    shippingAm: 8_000,
    priceDropEnabled: false,
    photo: "tapis-berbere.webp",
  },
  {
    title: "Smartphone Pixel 8 Pro 128 Go",
    sellerEmail: "amina@souk.ma",
    city: "Casablanca",
    askAm: 450_000,
    initialAskAm: 450_000,
    minOfferAm: 300_000,
    shippingAm: 5_000,
    priceDropEnabled: false,
    photo: "smartphone-pixel.webp",
  },
  {
    title: "Enceinte portable étanche",
    sellerEmail: "youssef@souk.ma",
    city: "Rabat",
    askAm: 35_000,
    initialAskAm: 35_000,
    minOfferAm: 20_000,
    shippingAm: 3_000,
    priceDropEnabled: false,
    photo: "enceinte-portable.webp",
  },
  {
    title: "Service à thé artisanal 12 pièces",
    sellerEmail: "salma@souk.ma",
    city: "Marrakech",
    askAm: 28_000,
    initialAskAm: 28_000,
    minOfferAm: 18_000,
    shippingAm: 4_000,
    priceDropEnabled: false,
    photo: "service-the.webp",
  },
  {
    title: "Lampe de bureau en bois",
    sellerEmail: "salma@souk.ma",
    city: "Marrakech",
    askAm: 50_000,
    initialAskAm: 50_000,
    minOfferAm: 30_000,
    shippingAm: 2_500,
    priceDropEnabled: false,
    photo: "lampe-bureau.webp",
  },
];

type WalletBody = {
  data: {
    mad_available: number;
    am_available: number;
    am_held: number;
    am_escrow: number;
  };
};

type MeBody = {
  data: {
    id: string;
    email: string;
    role: string;
    email_verified: boolean;
    kyc_status: string;
    wallet: { mad_available: number; am_available: number; am_held: number };
  };
};

type DashboardBody = {
  data: {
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
};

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

type KycListBody = {
  data: Array<{ user_id?: unknown; full_name?: unknown; [key: string]: unknown }>;
  page: number;
  limit: number;
  total: number;
};

let harness: TestHttpApp;
let sharedResetStatus: number;
let sharedResetBody: unknown;

beforeAll(async () => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  const bootstrapAdmin = createAdmin(harness.client, {
    email: "demo-bootstrap-admin@example.com",
  });
  const bootstrapSession = createAuthSession(harness, bootstrapAdmin);
  const response = await postDemoReset(harness, bootstrapSession, ADMIN_DEMO_RESET_PATH);
  sharedResetStatus = response.status;
  sharedResetBody = await response.json().catch(() => null);
}, 60_000);

afterAll(() => {
  harness.cleanup();
});

async function withHarness<T>(
  env: Record<string, string | undefined>,
  fn: (h: TestHttpApp) => Promise<T>,
): Promise<T> {
  const h = createTestHttpApp({ env });
  try {
    return await fn(h);
  } finally {
    h.cleanup();
  }
}

function allUsers(h: TestHttpApp = harness): UserRow[] {
  return h.client.db.select().from(users).all();
}

function emailOf(h: TestHttpApp, userId: string): string {
  const row = allUsers(h).find((user) => user.id === userId);
  if (row === undefined) {
    throw new Error(`Unknown user id ${userId}`);
  }
  return row.email;
}

function expectResetSuccess(status: number, body: unknown): DemoResetBody {
  expect(status).toBe(200);
  const parsed = body as DemoResetBody;
  expect(Object.keys(parsed)).toEqual(["data"]);
  expect(Object.keys(parsed.data).sort()).toEqual(["listings", "offers", "orders", "users"]);
  expect(parsed).toEqual({ data: { users: 9, listings: 20, offers: 16, orders: 7 } });
  return parsed;
}

/** Sum of ledger entries for one platform account kind, read directly from the DB. */
function platformSum(h: TestHttpApp, kind: string): number {
  const row = h.client.sqlite
    .prepare(
      `SELECT COALESCE(SUM(e.amount), 0) AS total
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id
       WHERE a.owner_type = 'PLATFORM' AND a.kind = ?`,
    )
    .get(kind) as { total: number };
  return row.total;
}

/**
 * Expected AM held for a buyer: amount + shipping of every PENDING buyer
 * offer, plus every COUNTERED parent whose seller counter is still PENDING
 * (its hold is still held). The counter-accepted parent is excluded: its
 * hold moved to escrow when the counter was accepted.
 */
function expectedHeldAm(h: TestHttpApp, userId: string): number {
  const rows = h.client.db.select().from(offers).all();
  const pendingCounterParents = new Set(
    rows
      .filter((row) => row.kind === "SELLER_COUNTER" && row.status === "PENDING")
      .map((row) => row.parentOfferId),
  );
  return rows
    .filter(
      (row) =>
        row.buyerId === userId &&
        row.kind === "BUYER_OFFER" &&
        (row.status === "PENDING" ||
          (row.status === "COUNTERED" && pendingCounterParents.has(row.id))),
    )
    .reduce((sum, row) => sum + row.amountAm + row.shippingAm, 0);
}

function expectedBuyerEscrowAm(h: TestHttpApp, userId: string): number {
  return h.client.db
    .select()
    .from(orders)
    .all()
    .filter(
      (row) =>
        row.buyerId === userId &&
        ["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"].includes(row.status),
    )
    .reduce((sum, row) => sum + row.totalAm, 0);
}

function notificationCount(h: TestHttpApp, userId: string, type?: string): number {
  return h.client.db
    .select()
    .from(notifications)
    .all()
    .filter((row) => row.userId === userId && (type === undefined || row.type === type)).length;
}

function snapshotDataset(h: TestHttpApp) {
  const userRows = allUsers(h);
  const listingRows = h.client.db.select().from(listings).all();
  const offerRows = h.client.db.select().from(offers).all();
  const orderRows = h.client.db.select().from(orders).all();
  const notifRows = h.client.db.select().from(notifications).all();
  const titleOf = (listingId: string): string =>
    listingRows.find((row) => row.id === listingId)?.title ?? listingId;

  return {
    fees_am: platformSum(h, "PLATFORM_AM_REVENUE"),
    users: userRows
      .map((user) => {
        const balances = getWalletBalances(h.client, user.id);
        return {
          email: user.email,
          mad_available: balances.mad,
          am_available: balances.amAvailable,
          am_held: balances.amHeld,
        };
      })
      .sort((a, b) => a.email.localeCompare(b.email)),
    listings: listingRows
      .map((row) => ({
        title: row.title,
        status: row.status,
        ask_am: row.askAm,
        initial_ask_am: row.initialAskAm,
        min_offer_am: row.minOfferAm,
        shipping_am: row.shippingAm,
        price_drop_enabled: row.priceDropEnabled === 1,
        offer_count: row.offerCount,
        seller_email: emailOf(h, row.sellerId),
      }))
      .sort((a, b) => a.title.localeCompare(b.title)),
    offers: offerRows
      .map((row) => ({
        buyer_email: emailOf(h, row.buyerId),
        listing_title: titleOf(row.listingId),
        amount_am: row.amountAm,
        kind: row.kind,
        status: row.status,
        fee_am: row.feeAm,
      }))
      .sort((a, b) =>
        `${a.buyer_email}|${a.listing_title}|${a.amount_am}|${a.kind}`.localeCompare(
          `${b.buyer_email}|${b.listing_title}|${b.amount_am}|${b.kind}`,
        ),
      ),
    orders: orderRows
      .map((row) => ({
        listing_title: titleOf(row.listingId),
        buyer_email: emailOf(h, row.buyerId),
        seller_email: emailOf(h, row.sellerId),
        status: row.status,
        item_price_am: row.itemPriceAm,
        shipping_am: row.shippingAm,
        total_am: row.totalAm,
        fee_am: row.feeAm,
        has_offer: row.offerId !== null,
      }))
      .sort((a, b) => a.listing_title.localeCompare(b.listing_title)),
    notifications: userRows
      .map((user) => {
        const byType: Record<string, number> = {};
        for (const row of notifRows.filter((n) => n.userId === user.id)) {
          byType[row.type] = (byType[row.type] ?? 0) + 1;
        }
        const sortedByType: Record<string, number> = {};
        for (const type of Object.keys(byType).sort()) {
          sortedByType[type] = byType[type] ?? 0;
        }
        return { email: user.email, by_type: sortedByType };
      })
      .sort((a, b) => a.email.localeCompare(b.email)),
  };
}

describe("POST /api/v1/admin/demo/reset shared seeded dataset", () => {
  it("returns the exact success counts", () => {
    expectResetSuccess(sharedResetStatus, sharedResetBody);
  });

  it("seeds exactly the 9 pinned users with roles, verification, and KYC states", () => {
    const rows = allUsers();
    expect(rows).toHaveLength(9);
    expect(rows.map((row) => row.email).sort()).toEqual(
      SEEDED_USERS.map((user) => user.email).sort(),
    );

    for (const expected of SEEDED_USERS) {
      const row = userByEmail(harness.client, expected.email);
      expect(row.name, `${expected.email} name`).toBe(expected.name);
      expect(row.role, `${expected.email} role`).toBe(expected.role);
      expect(row.status, `${expected.email} status`).toBe("ACTIVE");
      expect(row.kycStatus, `${expected.email} kyc`).toBe(expected.kycStatus);
      if (expected.verified) {
        expect(row.emailVerifiedAt, `${expected.email} verified`).not.toBeNull();
      } else {
        expect(row.emailVerifiedAt, `${expected.email} unverified`).toBeNull();
      }
      expect(row.passwordHash, `${expected.email} hash format`).toMatch(/^scrypt\$/);
      expect(row.passwordHash).not.toBe(DEMO_PASSWORD);
    }
  });

  it("gives every seeded user the exact final wallet balances via the wallet summary", async () => {
    for (const expected of SEEDED_USERS.filter((user) => user.verified)) {
      const session = await loginAsDemoUser(harness, expected.email);
      const row = session.userId;
      const response = await request(harness.app, "/api/v1/wallet", {
        cookies: session.cookies,
      });
      expect(response.status, `${expected.email} wallet status`).toBe(200);
      const body = (await response.json()) as WalletBody;
      expect(body.data.mad_available, `${expected.email} MAD`).toBe(expected.mad);
      expect(body.data.am_available, `${expected.email} AM available`).toBe(expected.amAvailable);
      expect(body.data.am_held, `${expected.email} AM held invariant`).toBe(
        expectedHeldAm(harness, row),
      );
      expect(body.data.am_escrow, `${expected.email} AM escrow`).toBe(
        expectedBuyerEscrowAm(harness, row),
      );
    }

    const hamza = await loginAsDemoUser(harness, "hamza@souk.ma");
    const meResponse = await request(harness.app, "/api/v1/me", {
      cookies: hamza.cookies,
    });
    expect(meResponse.status).toBe(200);
    const me = (await meResponse.json()) as MeBody;
    expect(me.data.email_verified).toBe(false);
    expect(me.data.wallet).toEqual({ mad_available: 0, am_available: 0, am_held: 0 });
  });

  it("holds the ledger invariants: zero-sum transactions, no negative user balances, escrow backing, fees 7400", () => {
    const unbalanced = harness.client.sqlite
      .prepare(
        `SELECT transaction_id, SUM(amount) AS total FROM ledger_entries
         GROUP BY transaction_id HAVING SUM(amount) <> 0`,
      )
      .all() as Array<{ transaction_id: string; total: number }>;
    expect(unbalanced).toEqual([]);

    const negative = harness.client.sqlite
      .prepare(
        `SELECT a.owner_id, a.kind, SUM(e.amount) AS total
         FROM ledger_entries e
         JOIN ledger_accounts a ON a.id = e.account_id
         WHERE a.owner_type = 'USER'
         GROUP BY a.owner_id, a.kind HAVING SUM(e.amount) < 0`,
      )
      .all() as unknown[];
    expect(negative).toEqual([]);

    const escrowBacking = harness.client.db
      .select()
      .from(orders)
      .all()
      .filter((row) => ["FUNDED", "SHIPPED", "DISPUTED"].includes(row.status))
      .reduce((sum, row) => sum + row.totalAm, 0);
    expect(platformSum(harness, "PLATFORM_AM_ESCROW")).toBe(escrowBacking);
    expect(platformSum(harness, "PLATFORM_AM_REVENUE")).toBe(7_400);
  });

  it("reports fees_am exactly 7400 and the exact dashboard totals as the seeded admin", async () => {
    const session = await loginAsDemoUser(harness, "admin@souk.ma");
    const response = await request(harness.app, "/api/v1/admin/dashboard", {
      cookies: session.cookies,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as DashboardBody;
    const gmv = harness.client.db
      .select()
      .from(orders)
      .all()
      .filter((row) => row.status === "COMPLETED")
      .reduce((sum, row) => sum + row.totalAm, 0);
    expect(body.data).toEqual({
      users: 9,
      sellers: 3,
      active_listings: 10,
      offers: 13,
      orders: 7,
      gmv_am: gmv,
      fees_am: 7_400,
      open_disputes: 1,
      pending_kyc: 1,
    });
  });

  it("seeds the 8 fixed categories through the public list", async () => {
    const response = await request(harness.app, "/api/v1/categories");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ slug: string; name_fr: string }>;
    };
    expect(body.data.map((row) => row.slug)).toEqual([
      "electronique",
      "mode",
      "maison",
      "sport",
      "beaute",
      "collection",
      "auto",
      "autres",
    ]);
    expect(countRows(harness.client, "categories")).toBe(8);
  });

  it("seeds 20 listings with the pinned status mix, 3 price-drop actives, every category, and only the 3 sellers", () => {
    const now = harness.clock.now();
    const rows = harness.client.db.select().from(listings).all();
    expect(rows).toHaveLength(20);

    const byStatus: Record<string, number> = {};
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    }
    // ACTIVE is pinned at 10: the brief's "11" cannot coexist with the pinned
    // total of 20 and the other four status counts (see header note).
    expect(byStatus).toEqual({ ACTIVE: 10, SOLD: 7, PAUSED: 1, EXPIRED: 1, REMOVED: 1 });

    const activeDrops = rows.filter((row) => row.status === "ACTIVE" && row.priceDropEnabled === 1);
    expect(activeDrops).toHaveLength(3);

    const categoryIds = new Set(
      harness.client.db
        .select()
        .from(categories)
        .all()
        .map((c) => c.id),
    );
    expect(categoryIds.size).toBe(8);
    for (const categoryId of categoryIds) {
      expect(
        rows.some((row) => row.categoryId === categoryId),
        `category ${categoryId} used`,
      ).toBe(true);
    }

    const sellerEmails = new Set(rows.map((row) => emailOf(harness, row.sellerId)));
    expect(sellerEmails).toEqual(new Set(["amina@souk.ma", "youssef@souk.ma", "salma@souk.ma"]));

    for (const row of rows) {
      expect(row.title.length, `${row.title} title length`).toBeGreaterThanOrEqual(5);
      expect(row.description.length, `${row.title} description`).toBeGreaterThanOrEqual(20);
      expect(LISTING_CITIES).toContain(row.city);
      expect(["NEUF", "COMME_NEUF", "BON_ETAT", "USAGE"]).toContain(row.condition);
      expect(categoryIds.has(row.categoryId)).toBe(true);
    }

    for (const row of rows.filter((r) => r.status === "ACTIVE")) {
      expect(row.expiresAt, `${row.title} active expiry`).toBeGreaterThan(now);
    }
    const removed = rows.filter((r) => r.status === "REMOVED");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.removedAt).not.toBeNull();
    expect(removed[0]?.removalReason?.trim().length ?? 0).toBeGreaterThan(0);
    const expired = rows.filter((r) => r.status === "EXPIRED");
    expect(expired).toHaveLength(1);
    expect(expired[0]?.expiresAt).toBeLessThan(now);
    for (const row of rows.filter((r) => r.status === "SOLD")) {
      expect(row.soldAt, `${row.title} sold_at`).not.toBeNull();
    }
    const paused = rows.filter((r) => r.status === "PAUSED");
    expect(paused[0]?.expiresAt).toBeGreaterThan(now);
  });

  it("seeds the 7 named ACTIVE listings exactly, including the Casque price drop via the public detail", async () => {
    const now = harness.clock.now();
    const rows = harness.client.db.select().from(listings).all();
    for (const expected of NAMED_LISTINGS) {
      const row = rows.find((r) => r.title === expected.title);
      expect(row, `listing ${expected.title}`).toBeDefined();
      if (row === undefined) continue;
      expect(row.status).toBe("ACTIVE");
      expect(emailOf(harness, row.sellerId)).toBe(expected.sellerEmail);
      expect(row.city).toBe(expected.city);
      expect(row.askAm).toBe(expected.askAm);
      expect(row.initialAskAm).toBe(expected.initialAskAm);
      expect(row.minOfferAm).toBe(expected.minOfferAm);
      expect(row.shippingAm).toBe(expected.shippingAm);
      expect(row.priceDropEnabled === 1).toBe(expected.priceDropEnabled);
      expect(row.expiresAt).toBeGreaterThan(now);
      if (expected.offerCount !== undefined) {
        expect(row.offerCount).toBe(expected.offerCount);
      }
    }

    const casque = rows.find((r) => r.title === NAMED_LISTINGS[0]?.title);
    expect(casque).toBeDefined();
    if (casque === undefined) return;
    const response = await request(harness.app, `/api/v1/listings/${casque.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        ask_am: number;
        initial_ask_am: number;
        min_offer_am: number;
        shipping_am: number;
        offer_count: number;
        price_drop_enabled: boolean;
        status: string;
      };
    };
    expect(body.data).toMatchObject({
      ask_am: 44_800,
      initial_ask_am: 45_000,
      min_offer_am: 25_000,
      shipping_am: 3_000,
      offer_count: 2,
      price_drop_enabled: true,
      status: "ACTIVE",
    });
  });

  it("stores 1-3 real WebP images per listing, byte-equal to the named product photos, served by the media route", async () => {
    const listingRows = harness.client.db.select().from(listings).all();
    const imageRows = harness.client.db.select().from(listingImages).all();
    expect(imageRows.length).toBeGreaterThanOrEqual(20);

    for (const listing of listingRows) {
      const own = imageRows.filter((row) => row.listingId === listing.id);
      expect(own.length, `${listing.title} image count`).toBeGreaterThanOrEqual(1);
      expect(own.length, `${listing.title} image count`).toBeLessThanOrEqual(3);
      for (const image of own) {
        expect(image.path).toMatch(/^listings\/[0-9a-f-]{36}\.webp$/);
        expect(image.mime).toBe("image/webp");
        const fullPath = path.join(harness.uploadDir, image.path);
        expect(existsSync(fullPath), `${image.path} exists`).toBe(true);
        expect(statSync(fullPath).size).toBe(image.sizeBytes);
      }
    }

    for (const expected of NAMED_LISTINGS) {
      const listing = listingRows.find((r) => r.title === expected.title);
      expect(listing, `named listing ${expected.title}`).toBeDefined();
      if (listing === undefined) continue;
      const first = imageRows
        .filter((row) => row.listingId === listing.id)
        .sort((a, b) => a.sortOrder - b.sortOrder)[0];
      expect(first, `${expected.title} first image`).toBeDefined();
      if (first === undefined) continue;
      const sourceBytes = readFileSync(path.join(PRODUCTS_DIR, expected.photo));
      const storedBytes = readFileSync(path.join(harness.uploadDir, first.path));
      expect(first.sizeBytes).toBe(sourceBytes.length);
      expect(storedBytes.equals(sourceBytes), `${expected.photo} bytes equal`).toBe(true);
    }

    const casque = listingRows.find((r) => r.title === NAMED_LISTINGS[0]?.title);
    const casqueFirst = casque
      ? imageRows
          .filter((row) => row.listingId === casque.id)
          .sort((a, b) => a.sortOrder - b.sortOrder)[0]
      : undefined;
    expect(casqueFirst).toBeDefined();
    if (casqueFirst === undefined) return;
    const media = await request(harness.app, `/media/${casqueFirst.path}`);
    expect(media.status).toBe(200);
    expect(media.headers.get("content-type")).toContain("image/webp");
    const mediaBytes = Buffer.from(await media.arrayBuffer());
    const sourceBytes = readFileSync(path.join(PRODUCTS_DIR, "casque-bluetooth.webp"));
    expect(mediaBytes.equals(sourceBytes)).toBe(true);
  });

  it("seeds the 16 pinned offers with exact pending/countered pairs and expiry deltas", () => {
    const offerRows = harness.client.db.select().from(offers).all();
    const listingRows = harness.client.db.select().from(listings).all();
    const titleOf = (id: string): string => listingRows.find((row) => row.id === id)?.title ?? id;
    const now = harness.clock.now();
    expect(offerRows).toHaveLength(16);

    const countKindStatus = (kind: string, status: string): number =>
      offerRows.filter((row) => row.kind === kind && row.status === status).length;
    expect(countKindStatus("BUYER_OFFER", "PENDING")).toBe(5);
    expect(countKindStatus("BUYER_OFFER", "COUNTERED")).toBe(3);
    expect(countKindStatus("BUYER_OFFER", "ACCEPTED")).toBe(5);
    expect(countKindStatus("SELLER_COUNTER", "PENDING")).toBe(2);
    expect(countKindStatus("SELLER_COUNTER", "ACCEPTED")).toBe(1);

    const namedPending: Array<{ buyer: string; listingTitle: string; amount: number }> = [
      {
        buyer: "fatima@souk.ma",
        listingTitle: "Casque Bluetooth à réduction de bruit",
        amount: 30_000,
      },
      {
        buyer: "mehdi@souk.ma",
        listingTitle: "Casque Bluetooth à réduction de bruit",
        amount: 28_000,
      },
      { buyer: "nadia@souk.ma", listingTitle: "Smartphone Pixel 8 Pro 128 Go", amount: 380_000 },
      { buyer: "karim@souk.ma", listingTitle: "Tapis berbère fait main 200x300", amount: 85_000 },
      { buyer: "youssef@souk.ma", listingTitle: "Lampe de bureau en bois", amount: 40_000 },
    ];
    for (const expected of namedPending) {
      const row = offerRows.find(
        (offer) =>
          offer.buyerId === userByEmail(harness.client, expected.buyer).id &&
          titleOf(offer.listingId) === expected.listingTitle &&
          offer.amountAm === expected.amount,
      );
      expect(row, `pending ${expected.buyer} -> ${expected.listingTitle}`).toBeDefined();
      if (row === undefined) continue;
      const listing = listingRows.find((r) => r.id === row.listingId);
      expect(row.kind).toBe("BUYER_OFFER");
      expect(row.status).toBe("PENDING");
      expect(row.feeAm).toBe(200);
      expect(row.shippingAm).toBe(listing?.shippingAm);
      expect(row.expiresAt - row.createdAt).toBe(172_800_000);
      expect(row.expiresAt).toBeGreaterThan(now);
      const snapshot = JSON.parse(row.listingSnapshotJson) as {
        listing_id?: unknown;
        seller_id?: unknown;
      };
      expect(snapshot.listing_id).toBe(row.listingId);
      expect(snapshot.seller_id).toBe(row.sellerId);
    }

    const namedCounters: Array<{
      buyer: string;
      listingTitle: string;
      parentAmount: number;
      counterAmount: number;
    }> = [
      {
        buyer: "karim@souk.ma",
        listingTitle: "Montre connectée sport GPS",
        parentAmount: 55_000,
        counterAmount: 65_000,
      },
      {
        buyer: "fatima@souk.ma",
        listingTitle: "Enceinte portable étanche",
        parentAmount: 25_000,
        counterAmount: 30_000,
      },
    ];
    for (const expected of namedCounters) {
      const parent = offerRows.find(
        (offer) =>
          offer.buyerId === userByEmail(harness.client, expected.buyer).id &&
          titleOf(offer.listingId) === expected.listingTitle &&
          offer.amountAm === expected.parentAmount,
      );
      expect(parent, `countered parent ${expected.buyer}`).toBeDefined();
      if (parent === undefined) continue;
      expect(parent.status).toBe("COUNTERED");
      const counter = offerRows.find((offer) => offer.parentOfferId === parent.id);
      expect(counter, `counter for ${expected.buyer}`).toBeDefined();
      if (counter === undefined) continue;
      expect(counter.kind).toBe("SELLER_COUNTER");
      expect(counter.status).toBe("PENDING");
      expect(counter.amountAm).toBe(expected.counterAmount);
      expect(counter.feeAm).toBe(0);
      expect(counter.expiresAt - counter.createdAt).toBe(86_400_000);
      expect(counter.expiresAt).toBeGreaterThan(now);
    }

    const acceptedCounter = offerRows.find(
      (row) => row.kind === "SELLER_COUNTER" && row.status === "ACCEPTED",
    );
    expect(acceptedCounter).toBeDefined();
    if (acceptedCounter === undefined) return;
    expect(acceptedCounter.feeAm).toBe(0);
    const acceptedParent = offerRows.find((row) => row.id === acceptedCounter.parentOfferId);
    expect(acceptedParent?.status).toBe("COUNTERED");
    expect(acceptedParent?.kind).toBe("BUYER_OFFER");
  });

  it("seeds the 7 pinned orders with lifecycle fields, fees, reviews, dispute, and cancellations", () => {
    const now = harness.clock.now();
    const orderRows = harness.client.db.select().from(orders).all();
    const offerRows = harness.client.db.select().from(offers).all();
    const reviewRows = harness.client.db.select().from(reviews).all();
    const disputeRows = harness.client.db.select().from(disputes).all();
    expect(orderRows).toHaveLength(7);

    const byStatus: Record<string, number> = {};
    for (const row of orderRows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      expect(row.totalAm, "total = item + shipping").toBe(row.itemPriceAm + row.shippingAm);
    }
    expect(byStatus).toEqual({ FUNDED: 1, SHIPPED: 1, DISPUTED: 1, COMPLETED: 2, CANCELLED: 2 });

    const funded = orderRows.find((row) => row.status === "FUNDED");
    expect(funded?.shipByAt).toBeGreaterThan(now);

    const shipped = orderRows.find((row) => row.status === "SHIPPED");
    expect(shipped, "shipped order").toBeDefined();
    if (shipped !== undefined) {
      expect(shipped.offerId).toBeNull();
      expect(shipped.feeAm).toBe(100);
      expect(shipped.carrier?.trim().length ?? 0).toBeGreaterThan(0);
      expect(shipped.trackingNumber?.trim().length ?? 0).toBeGreaterThan(0);
      expect(shipped.shippedAt).not.toBeNull();
      expect(shipped.shippedAt ?? now).toBeLessThan(now);
      expect(shipped.autoConfirmAt).not.toBeNull();
      expect(shipped.autoConfirmAt ?? 0).toBeGreaterThan(now);
    }

    const disputed = orderRows.find((row) => row.status === "DISPUTED");
    expect(disputed, "disputed order").toBeDefined();
    if (disputed !== undefined) {
      expect(disputed.deliveredAt).not.toBeNull();
      expect(disputed.disputeWindowEndsAt).not.toBeNull();
      expect(disputed.disputeWindowEndsAt ?? 0).toBeGreaterThan(now);
      const dispute = disputeRows.find((row) => row.orderId === disputed.id);
      expect(dispute?.status).toBe("OPEN");
      expect(dispute?.openedBy).toBe(disputed.buyerId);
    }

    const completed = orderRows.filter((row) => row.status === "COMPLETED");
    expect(completed).toHaveLength(2);
    const counterFunded = completed.filter((row) => {
      const offer = offerRows.find((o) => o.id === row.offerId);
      return offer?.kind === "SELLER_COUNTER" && offer.status === "ACCEPTED";
    });
    expect(counterFunded).toHaveLength(1);
    expect(counterFunded[0]?.feeAm).toBe(200);

    for (const order of orderRows) {
      if (order.id === shipped?.id) continue;
      if (counterFunded.some((row) => row.id === order.id)) continue;
      const offer = offerRows.find((o) => o.id === order.offerId);
      expect(offer?.kind, `order ${order.id} offer kind`).toBe("BUYER_OFFER");
      expect(offer?.status).toBe("ACCEPTED");
      expect(order.feeAm, `order ${order.id} fee`).toBe(200);
      expect(offer?.feeAm).toBe(200);
    }

    const completedReviews = completed.map((order) =>
      reviewRows.find((row) => row.orderId === order.id),
    );
    expect(completedReviews).toHaveLength(2);
    expect(completedReviews.map((row) => row?.rating).sort()).toEqual([4, 5]);
    for (const review of completedReviews) {
      expect(review, "completed order review").toBeDefined();
      expect((review?.comment ?? "").trim().length).toBeGreaterThanOrEqual(10);
    }

    const cancelled = orderRows.filter((row) => row.status === "CANCELLED");
    expect(cancelled.map((row) => row.cancelReason).sort()).toEqual([
      "BUYER_CANCELLED",
      "SHIP_DEADLINE_MISSED",
    ]);
    const noShip = cancelled.find((row) => row.cancelReason === "SHIP_DEADLINE_MISSED");
    expect(noShip?.cancelledAt).toBe(noShip?.shipByAt);
    expect(noShip?.shipByAt).toBeLessThan(now);
  });

  it("writes ORDER_FUNDED and the applicable lifecycle audit rows for every seeded order", async () => {
    const session = await loginAsDemoUser(harness, "admin@souk.ma");
    const orderRows = harness.client.db.select().from(orders).all();
    expect(orderRows).toHaveLength(7);
    for (const order of orderRows) {
      const response = await request(
        harness.app,
        `/api/v1/admin/audit?entity_type=ORDER&entity_id=${order.id}&limit=50`,
        { cookies: session.cookies },
      );
      expect(response.status, `audit for order ${order.id}`).toBe(200);
      const body = (await response.json()) as AuditBody;
      expect(body.total).toBeGreaterThanOrEqual(1);
      const actions = body.data.map((item) => item.action);
      expect(actions, `order ${order.id} ORDER_FUNDED`).toContain("ORDER_FUNDED");
      if (order.status === "SHIPPED") {
        expect(actions).toContain("ORDER_SHIPPED");
      }
      if (order.status === "DISPUTED") {
        expect(actions).toContain("ORDER_DELIVERED");
        expect(actions).toContain("ORDER_DISPUTED");
      }
      if (order.status === "COMPLETED") {
        expect(actions).toContain("ORDER_COMPLETED");
      }
      if (order.status === "CANCELLED" && order.cancelReason === "BUYER_CANCELLED") {
        expect(actions).toContain("ORDER_CANCELLED");
      }
      if (order.status === "CANCELLED" && order.cancelReason === "SHIP_DEADLINE_MISSED") {
        expect(actions).toContain("ORDER_AUTO_CANCELLED");
      }
    }
  });

  it("inserts exactly one DEMO_RESET audit row for the seeded admin", async () => {
    const session = await loginAsDemoUser(harness, "admin@souk.ma");
    const response = await request(harness.app, "/api/v1/admin/audit?action=DEMO_RESET&limit=50", {
      cookies: session.cookies,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as AuditBody;
    expect(body.total).toBe(1);
    const item = body.data[0];
    expect(item?.actor_id).toBe(userByEmail(harness.client, "admin@souk.ma").id);
    expect(item?.entity_type).toBe("APP");
    expect(item?.entity_id).toBe("demo");
    expect(item?.metadata).toBeNull();
  });

  it("seeds the pinned KYC submissions with fake JPEG documents and only hamza pending in the admin queue", async () => {
    const rows = harness.client.db.select().from(kycSubmissions).all();
    expect(rows).toHaveLength(9);

    const byUser = (email: string): typeof rows =>
      rows.filter((row) => row.userId === userByEmail(harness.client, email).id);

    for (const email of [
      "amina@souk.ma",
      "youssef@souk.ma",
      "salma@souk.ma",
      "karim@souk.ma",
      "fatima@souk.ma",
      "mehdi@souk.ma",
    ]) {
      const own = byUser(email);
      expect(own, `${email} submissions`).toHaveLength(1);
      expect(own[0]?.status).toBe("APPROVED");
    }
    const nadia = byUser("nadia@souk.ma");
    expect(nadia.map((row) => row.status).sort()).toEqual(["APPROVED", "REJECTED"]);
    const rejected = nadia.find((row) => row.status === "REJECTED");
    expect(rejected?.rejectionReason?.trim().length ?? 0).toBeGreaterThan(0);
    expect(rejected?.rejectionReason ?? "").toContain("Document");

    const hamzaRows = byUser("hamza@souk.ma");
    expect(hamzaRows).toHaveLength(1);
    expect(hamzaRows[0]?.status).toBe("PENDING");
    expect(hamzaRows[0]?.fullName).toBe("Hamza Idrissi");
    expect(byUser("admin@souk.ma")).toHaveLength(0);

    for (const row of rows) {
      expect(row.documentMime, `document mime ${row.id}`).toBe("image/jpeg");
      const fullPath = path.join(harness.uploadDir, row.documentPath);
      expect(existsSync(fullPath), `kyc document ${row.documentPath}`).toBe(true);
      const bytes = readFileSync(fullPath);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      expect(bytes[2]).toBe(0xff);
    }

    const session = await loginAsDemoUser(harness, "admin@souk.ma");
    const pending = await request(harness.app, "/api/v1/admin/kyc?status=pending&limit=50", {
      cookies: session.cookies,
    });
    expect(pending.status).toBe(200);
    const pendingBody = (await pending.json()) as KycListBody;
    expect(pendingBody.total).toBe(1);
    expect(pendingBody.data[0]?.user_id).toBe(userByEmail(harness.client, "hamza@souk.ma").id);
    expect(pendingBody.data[0]?.full_name).toBe("Hamza Idrissi");
    expect(JSON.stringify(pendingBody)).not.toContain("document_path");

    const all = await request(harness.app, "/api/v1/admin/kyc?limit=50", {
      cookies: session.cookies,
    });
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as KycListBody;
    expect(allBody.total).toBe(9);
    const serialized = JSON.stringify(allBody);
    expect(serialized).not.toContain("document_path");
    for (const row of rows) {
      expect(serialized).not.toContain(row.documentPath);
    }
  });

  it("seeds the pinned notifications for the correct recipients and none of the forbidden ones", () => {
    const orderRows = harness.client.db.select().from(orders).all();
    const offerRows = harness.client.db.select().from(offers).all();
    const userId = (email: string): string => userByEmail(harness.client, email).id;
    const count = (email: string, type: string): number =>
      notificationCount(harness, userId(email), type);

    for (const expected of SEEDED_USERS.filter((user) => user.verified)) {
      expect(
        count(expected.email, "EMAIL_VERIFICATION"),
        `${expected.email} verification notif`,
      ).toBe(1);
    }
    for (const email of [
      "amina@souk.ma",
      "youssef@souk.ma",
      "salma@souk.ma",
      "karim@souk.ma",
      "fatima@souk.ma",
      "mehdi@souk.ma",
      "nadia@souk.ma",
    ]) {
      expect(count(email, "KYC_APPROVED"), `${email} kyc approved`).toBeGreaterThanOrEqual(1);
    }
    expect(count("nadia@souk.ma", "KYC_REJECTED")).toBeGreaterThanOrEqual(1);
    const nadiaRejectedBody = harness.client.db
      .select()
      .from(notifications)
      .all()
      .find((row) => row.userId === userId("nadia@souk.ma") && row.type === "KYC_REJECTED")?.body;
    const nadiaReason = harness.client.db
      .select()
      .from(kycSubmissions)
      .all()
      .find(
        (row) => row.userId === userId("nadia@souk.ma") && row.status === "REJECTED",
      )?.rejectionReason;
    expect(nadiaRejectedBody).toContain(nadiaReason ?? "§missing-reason§");

    expect(count("hamza@souk.ma", "KYC_SUBMITTED")).toBeGreaterThanOrEqual(1);
    expect(count("amina@souk.ma", "OFFER_RECEIVED")).toBeGreaterThanOrEqual(3);
    expect(count("karim@souk.ma", "OFFER_COUNTERED")).toBeGreaterThanOrEqual(1);
    expect(count("fatima@souk.ma", "OFFER_COUNTERED")).toBeGreaterThanOrEqual(1);

    const acceptedBuyerOrders = orderRows.filter((order) => {
      const offer = offerRows.find((row) => row.id === order.offerId);
      return offer?.kind === "BUYER_OFFER";
    });
    expect(
      acceptedBuyerOrders.some(
        (order) => notificationCount(harness, order.buyerId, "OFFER_ACCEPTED") >= 1,
      ),
    ).toBe(true);
    const counterOrder = orderRows.find((order) => {
      const offer = offerRows.find((row) => row.id === order.offerId);
      return offer?.kind === "SELLER_COUNTER";
    });
    expect(counterOrder, "counter-funded order").toBeDefined();
    if (counterOrder !== undefined) {
      expect(
        notificationCount(harness, counterOrder.sellerId, "OFFER_ACCEPTED"),
      ).toBeGreaterThanOrEqual(1);
    }

    expect(
      orderRows.some(
        (order) =>
          notificationCount(harness, order.buyerId, "ORDER_FUNDED") >= 1 &&
          notificationCount(harness, order.sellerId, "ORDER_FUNDED") >= 1,
      ),
    ).toBe(true);

    const shipped = orderRows.find((row) => row.status === "SHIPPED");
    const disputed = orderRows.find((row) => row.status === "DISPUTED");
    const completed = orderRows.filter((row) => row.status === "COMPLETED");
    if (shipped !== undefined) {
      expect(notificationCount(harness, shipped.buyerId, "ORDER_SHIPPED")).toBeGreaterThanOrEqual(
        1,
      );
    }
    if (disputed !== undefined) {
      expect(
        notificationCount(harness, disputed.sellerId, "ORDER_DELIVERED"),
      ).toBeGreaterThanOrEqual(1);
      expect(
        notificationCount(harness, disputed.sellerId, "ORDER_DISPUTED"),
      ).toBeGreaterThanOrEqual(1);
    }
    expect(
      completed.some(
        (order) =>
          notificationCount(harness, order.buyerId, "ORDER_COMPLETED") >= 1 &&
          notificationCount(harness, order.sellerId, "ORDER_COMPLETED") >= 1,
      ),
    ).toBe(true);
    for (const order of completed) {
      expect(notificationCount(harness, order.sellerId, "REVIEW_RECEIVED")).toBeGreaterThanOrEqual(
        1,
      );
    }

    const buyerCancelled = orderRows.find(
      (row) => row.status === "CANCELLED" && row.cancelReason === "BUYER_CANCELLED",
    );
    const noShip = orderRows.find(
      (row) => row.status === "CANCELLED" && row.cancelReason === "SHIP_DEADLINE_MISSED",
    );
    if (buyerCancelled !== undefined) {
      expect(
        notificationCount(harness, buyerCancelled.sellerId, "ORDER_CANCELLED"),
      ).toBeGreaterThanOrEqual(1);
    }
    if (noShip !== undefined) {
      expect(notificationCount(harness, noShip.buyerId, "ORDER_CANCELLED")).toBeGreaterThanOrEqual(
        1,
      );
    }

    expect(
      harness.client.db
        .select()
        .from(notifications)
        .all()
        .filter((row) => row.type === "DISPUTE_RESOLVED"),
    ).toHaveLength(0);

    const sellerIds = new Set(
      harness.client.db
        .select()
        .from(listings)
        .all()
        .map((row) => row.sellerId),
    );
    for (const sellerId of sellerIds) {
      expect(notificationCount(harness, sellerId, "LISTING_PUBLISHED")).toBeGreaterThanOrEqual(1);
    }
    const nonCancelledSellerIds = new Set(
      orderRows.filter((row) => row.status !== "CANCELLED").map((row) => row.sellerId),
    );
    expect(nonCancelledSellerIds.size).toBeGreaterThanOrEqual(1);
    for (const sellerId of nonCancelledSellerIds) {
      expect(notificationCount(harness, sellerId, "LISTING_SOLD")).toBeGreaterThanOrEqual(1);
    }

    const adminRows = harness.client.db
      .select()
      .from(notifications)
      .all()
      .filter((row) => row.userId === userId("admin@souk.ma"));
    expect(adminRows).toHaveLength(1);
    expect(adminRows[0]?.type).toBe("EMAIL_VERIFICATION");
    // The brief also says "hamza has ZERO notifications", which cannot hold
    // together with its own pinned KYC_SUBMITTED (hamza) presence: the real
    // submit flow notifies the submitter. Pinned instead: KYC_SUBMITTED is
    // hamza's ONLY notification type (no verification/wallet/offer mail).
    // Flagged to the manager as a contradictory pin (see header/report).
    const hamzaRows = harness.client.db
      .select()
      .from(notifications)
      .all()
      .filter((row) => row.userId === userId("hamza@souk.ma"));
    expect(hamzaRows).toHaveLength(count("hamza@souk.ma", "KYC_SUBMITTED"));
    expect(hamzaRows.every((row) => row.type === "KYC_SUBMITTED")).toBe(true);
  });

  it("mirrors every seeded notification into exactly one null-token outbox row per user", () => {
    const outbox = getOutbox(harness.client);
    expect(allUsers()).toHaveLength(9);
    expect(
      notificationCount(harness, userByEmail(harness.client, "amina@souk.ma").id),
    ).toBeGreaterThan(0);
    for (const user of allUsers()) {
      const mirrored = outbox.filter(
        (row) => row.toEmail === user.email && row.tokenLink === null,
      ).length;
      expect(mirrored, `${user.email} mirrored outbox`).toBe(notificationCount(harness, user.id));
    }
  });

  it("seeds working token e-mails: hamza verification and one reset link per §1 account, hashed and unexpired", () => {
    const now = harness.clock.now();
    const outbox = getOutbox(harness.client);
    const tokenRows = harness.client.db.select().from(emailTokens).all();

    const hamzaLinks = outbox.filter(
      (row) => row.toEmail === "hamza@souk.ma" && row.tokenLink?.includes("/verifier?token="),
    );
    expect(hamzaLinks).toHaveLength(1);
    const hamzaToken = tokenFromLink(hamzaLinks[0]?.tokenLink);
    expect(hamzaLinks[0]?.tokenLink).toMatch(/\/verifier\?token=[A-Za-z0-9_-]+/);
    const hamzaTokenRow = tokenRows.find(
      (row) =>
        row.userId === userByEmail(harness.client, "hamza@souk.ma").id &&
        row.type === "EMAIL_VERIFICATION",
    );
    expect(hamzaTokenRow?.tokenHash).toBe(createHash("sha256").update(hamzaToken).digest("hex"));
    expect(hamzaTokenRow?.usedAt).toBeNull();
    expect(hamzaTokenRow?.expiresAt).toBeGreaterThan(now);

    for (const expected of SEEDED_USERS.filter((user) => user.verified)) {
      const links = outbox.filter(
        (row) => row.toEmail === expected.email && row.tokenLink?.includes("/reinitialiser?token="),
      );
      expect(links, `${expected.email} reset link rows`).toHaveLength(1);
      expect(links[0]?.tokenLink).toMatch(/\/reinitialiser\?token=[A-Za-z0-9_-]+/);
      const token = tokenFromLink(links[0]?.tokenLink);
      const tokenRow = tokenRows.find(
        (row) =>
          row.userId === userByEmail(harness.client, expected.email).id &&
          row.type === "PASSWORD_RESET",
      );
      expect(tokenRow?.tokenHash, `${expected.email} reset hash`).toBe(
        createHash("sha256").update(token).digest("hex"),
      );
      expect(tokenRow?.usedAt).toBeNull();
      expect(tokenRow?.expiresAt).toBeGreaterThan(now);
    }
  });
});

describe("demo reset behavior on fresh harnesses", () => {
  it("wipes marker data, destroys the caller session, clears the clock offset, and reseeds from scratch", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const bootstrapAdmin = createAdmin(h.client, { email: "marker-admin@example.com" });
      const markerUser = createUser(h.client, { email: "marker-user@example.com" });
      createAuthSession(h, markerUser);
      createListingRow(h.client, {
        seller: markerUser,
        title: "Article marqueur à effacer",
        now: h.clock.now(),
      });
      h.clock.advance(7 * DAY_MS);
      expect(h.clock.getOffsetMs()).toBe(7 * DAY_MS);
      // The bootstrap session is created AFTER the 7-day advance on purpose:
      // a session minted at T0 expires at T0 + SESSION_TTL_DAYS (7d), and
      // loadSession rejects expiresAt <= now, so a pre-advance session would
      // be expired (401) before the reset handler ever runs. Minting it at
      // the advanced now keeps it valid while preserving the 7-day offset
      // setup this test asserts is cleared by the reset.
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);

      const response = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(response.status, await response.json());

      expect(countRows(h.client, "sessions")).toBe(0);
      expect(
        h.client.db
          .select()
          .from(appSettings)
          .all()
          .filter((row) => row.key === "demo_clock_offset_ms"),
      ).toHaveLength(0);
      expect(h.clock.getOffsetMs()).toBe(0);

      const tables = (
        h.client.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toEqual(EXPECTED_SCHEMA_TABLES);
      expect(h.client.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(countRows(h.client, "categories")).toBe(8);
      expect(countRows(h.client, "users")).toBe(9);
      expect(countRows(h.client, "listings")).toBe(20);
      expect(
        h.client.db
          .select()
          .from(listings)
          .all()
          .some((row) => row.title.includes("marqueur")),
      ).toBe(false);

      const oldSession = await request(h.app, "/api/v1/me", {
        cookies: bootstrapSession.cookies,
      });
      await expectHttpError(oldSession, 401, "UNAUTHENTICATED");

      const markerLogin = await loginResponse(h, "marker-user@example.com", "Marker1234");
      await expectHttpError(markerLogin, 401, "UNAUTHENTICATED");
      expect(
        h.client.db
          .select()
          .from(users)
          .all()
          .some((row) => row.email === "marker-user@example.com"),
      ).toBe(false);

      const seededSession = await loginAsDemoUser(h, "admin@souk.ma");
      const me = await request(h.app, "/api/v1/me", { cookies: seededSession.cookies });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as MeBody;
      expect(meBody.data.email).toBe("admin@souk.ma");
      expect(meBody.data.role).toBe("admin");

      const auditRows = h.client.db
        .select()
        .from(auditLog)
        .all()
        .filter((row) => row.action === "DEMO_RESET");
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.actorId).toBe(userByEmail(h.client, "admin@souk.ma").id);
      expect(auditRows[0]?.entityType).toBe("APP");
      expect(auditRows[0]?.entityId).toBe("demo");
      expect(auditRows[0]?.metadataJson).toBeNull();
    });
  });

  it("reseeds deterministically: two resets produce identical snapshots, one DEMO_RESET row, and a stable Casque id", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const bootstrapAdmin = createAdmin(h.client, { email: "determinism-admin@example.com" });
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);
      const first = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(first.status, await first.json());
      const snapshot1 = snapshotDataset(h);
      const casqueId1 = h.client.db
        .select()
        .from(listings)
        .all()
        .find((row) => row.title === "Casque Bluetooth à réduction de bruit")?.id;
      expect(casqueId1).toBeDefined();

      const seededAdmin = await loginAsDemoUser(h, "admin@souk.ma");
      const second = await postDemoReset(h, seededAdmin, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(second.status, await second.json());

      const snapshot2 = snapshotDataset(h);
      expect(snapshot2).toEqual(snapshot1);
      const casqueId2 = h.client.db
        .select()
        .from(listings)
        .all()
        .find((row) => row.title === "Casque Bluetooth à réduction de bruit")?.id;
      expect(casqueId2).toBe(casqueId1);

      const auditRows = h.client.db
        .select()
        .from(auditLog)
        .all()
        .filter((row) => row.action === "DEMO_RESET");
      expect(auditRows).toHaveLength(1);

      const oldSession = await request(h.app, "/api/v1/me", {
        cookies: seededAdmin.cookies,
      });
      await expectHttpError(oldSession, 401, "UNAUTHENTICATED");
    });
  });

  it("resets through the alias endpoint with the same shape and wipe semantics", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const bootstrapAdmin = createAdmin(h.client, { email: "alias-admin@example.com" });
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);
      const first = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(first.status, await first.json());

      createUser(h.client, { email: "alias-marker@example.com" });
      const seededAdmin = await loginAsDemoUser(h, "admin@souk.ma");
      const aliased = await postDemoReset(h, seededAdmin, ALIAS_DEMO_RESET_PATH);
      expectResetSuccess(aliased.status, await aliased.json());

      expect(
        h.client.db
          .select()
          .from(users)
          .all()
          .some((row) => row.email === "alias-marker@example.com"),
      ).toBe(false);
      expect(countRows(h.client, "users")).toBe(9);
      expect(countRows(h.client, "listings")).toBe(20);
    });
  });

  it("leaves the database untouched and returns 404 DEMO_DISABLED on both endpoints when DEMO_MODE=false", async () => {
    await withHarness({ DEMO_MODE: "false" }, async (h) => {
      expect(h.config.demoMode).toBe(false);
      const factoryAdmin = createAdmin(h.client, { email: "disabled-admin@example.com" });
      const adminSession = createAuthSession(h, factoryAdmin);

      const registered = await anonCsrfPost(h, "/api/v1/auth/register", {
        name: "Marqueur Désactivé",
        email: "disabled-marker@example.com",
        password: "Marker1234",
      });
      expect(registered.status).toBe(201);
      expect(countRows(h.client, "users")).toBe(2);

      for (const path of DEMO_RESET_PATHS) {
        const response = await postDemoReset(h, adminSession, path);
        await expectHttpError(response, 404, "DEMO_DISABLED");
      }

      expect(countRows(h.client, "users")).toBe(2);
      expect(
        h.client.db
          .select()
          .from(users)
          .all()
          .some((row) => row.email === "admin@souk.ma"),
      ).toBe(false);

      const markerSession = await loginAsDemoUser(h, "disabled-marker@example.com", "Marker1234");
      const me = await request(h.app, "/api/v1/me", { cookies: markerSession.cookies });
      expect(me.status).toBe(200);

      const seededLogin = await loginResponse(h, "admin@souk.ma", DEMO_PASSWORD);
      await expectHttpError(seededLogin, 401, "UNAUTHENTICATED");
    });
  });

  it("verifies hamza through the seeded verification token and grants the 1000 MAD welcome bonus", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const bootstrapAdmin = createAdmin(h.client, { email: "hamza-admin@example.com" });
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);
      const reset = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(reset.status, await reset.json());

      const links = getOutbox(h.client).filter(
        (row) => row.toEmail === "hamza@souk.ma" && row.tokenLink?.includes("/verifier?token="),
      );
      expect(links).toHaveLength(1);
      const token = tokenFromLink(links[0]?.tokenLink);

      const verified = await anonCsrfPost(h, "/api/v1/auth/verify-email", { token });
      expect(verified.status).toBe(200);
      expect((await verified.json()) as unknown).toEqual({ data: { verified: true } });

      const hamza = await loginAsDemoUser(h, "hamza@souk.ma");
      const me = await request(h.app, "/api/v1/me", { cookies: hamza.cookies });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as MeBody;
      expect(meBody.data.email_verified).toBe(true);
      expect(meBody.data.wallet).toEqual({
        mad_available: 100_000,
        am_available: 0,
        am_held: 0,
      });
    });
  });

  it("resets amina's password through her seeded reset token while the other seven tokens stay unused", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const bootstrapAdmin = createAdmin(h.client, { email: "resetpw-admin@example.com" });
      const bootstrapSession = createAuthSession(h, bootstrapAdmin);
      const reset = await postDemoReset(h, bootstrapSession, ADMIN_DEMO_RESET_PATH);
      expectResetSuccess(reset.status, await reset.json());

      const outbox = getOutbox(h.client);
      const verifiedEmails = SEEDED_USERS.filter((user) => user.verified).map((user) => user.email);
      const tokenByEmail = new Map<string, string>();
      for (const email of verifiedEmails) {
        const links = outbox.filter(
          (row) => row.toEmail === email && row.tokenLink?.includes("/reinitialiser?token="),
        );
        expect(links, `${email} reset rows`).toHaveLength(1);
        expect(links[0]?.tokenLink).not.toBeNull();
        tokenByEmail.set(email, tokenFromLink(links[0]?.tokenLink));
      }

      const aminaToken = tokenByEmail.get("amina@souk.ma");
      expect(aminaToken).toBeDefined();
      if (aminaToken === undefined) return;
      const changed = await anonCsrfPost(h, "/api/v1/auth/reset-password", {
        token: aminaToken,
        password: "AminaNouveau2026",
      });
      expect(changed.status).toBe(200);

      const oldLogin = await loginResponse(h, "amina@souk.ma", DEMO_PASSWORD);
      await expectHttpError(oldLogin, 401, "UNAUTHENTICATED");
      const newSession = await loginAsDemoUser(h, "amina@souk.ma", "AminaNouveau2026");
      const me = await request(h.app, "/api/v1/me", { cookies: newSession.cookies });
      expect(me.status).toBe(200);
      expect(((await me.json()) as MeBody).data.email).toBe("amina@souk.ma");

      const tokenRows = h.client.db.select().from(emailTokens).all();
      for (const email of verifiedEmails) {
        const row = tokenRows.find(
          (candidate) =>
            candidate.userId === userByEmail(h.client, email).id &&
            candidate.type === "PASSWORD_RESET",
        );
        if (email === "amina@souk.ma") {
          expect(row?.usedAt).not.toBeNull();
        } else {
          expect(row?.usedAt, `${email} token untouched`).toBeNull();
        }
      }
    });
  });
});
