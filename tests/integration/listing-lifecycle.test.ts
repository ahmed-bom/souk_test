import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, ledgerTransactions, listings, offers, orders } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { AppError, type ErrorCode } from "../../src/domain/errors.js";
import { createListingService } from "../../src/services/listing.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createTestHttpApp,
  type ListingRow,
  type OfferRow,
  type RequestOptions,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  postBuyAmSetup,
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M4-05 listing lifecycle contract (manager-defined, PLAN.md §4.2, §4.3, §5.2, §6.2,
// §8.1, §8.3; docs/API.md §1.6, §6, §14; docs/TESTING.md §2–§7):
// - PATCH /api/v1/listings/:id is KYC-owner, JSON, CSRF + idempotency. It is allowed
//   only for ACTIVE/PAUSED, re-validates the final listing state, charges exactly one
//   flat 2 AM EDIT_FEE only when a material field actually changes, charges nothing
//   for title/description/city, resets initial_ask_am and price_drop_count when the
//   ask changes, and leaves existing offers untouched.
// - Pause ACTIVE -> PAUSED, resume PAUSED with a future expiry -> ACTIVE, both free.
// - Seller remove charges 2 AM with no pending buyer offers and no pending seller
//   counters, and 10 AM otherwise from USER_AM_AVAILABLE to PLATFORM_AM_REVENUE as
//   REMOVAL_FEE. It cancels every PENDING BUYER_OFFER and PENDING SELLER_COUNTER,
//   releases the full hold backing a cancelled buyer offer or a cancelled counter's
//   parent offer, credits 1 AM per cancelled row from platform revenue to the buyer,
//   and leaves COUNTERED parents terminal. Orders block removal with no state change.
// - ListingService.getRemovalQuote applies the same owner/status/order guards as remove
//   and returns the exact fee and pending cancellation count without mutating data.
// - Admin remove allows ACTIVE/PAUSED/EXPIRED, takes a trimmed 3..500 reason, charges
//   the seller nothing, applies the same cancellations/credits, sets removal_reason,
//   and writes an audit_log row.
// - All mutations require CSRF and a UUID Idempotency-Key. Replays return the stored
//   response without a second fee; a different payload with the same key conflicts.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Holds are posted through the real ledger service
// and offer rows through the real factory. No domain, service, or database mock.

const DAY_MS = 86_400_000;
const MATERIAL_EDIT_FEE = 200;
const REMOVAL_FEE_NO_PENDING = 200;
const REMOVAL_FEE_PENDING = 1_000;
const FEE_CREDIT = 100;
const DETAIL_KEYS = [
  "ask_am",
  "category",
  "city",
  "condition",
  "created_at",
  "description",
  "expires_at",
  "id",
  "images",
  "initial_ask_am",
  "min_offer_am",
  "offer_count",
  "price_drop_count",
  "price_drop_enabled",
  "seller",
  "seller_id",
  "shipping_am",
  "status",
  "title",
];

type ListingCategory = { id: string; slug: string; name_fr: string };
type ListingSeller = {
  id: string;
  name: string;
  rating: number | null;
  review_count: number;
  member_since: number;
};
type ListingDetail = {
  id: string;
  seller_id: string;
  category: ListingCategory;
  title: string;
  description: string;
  condition: string;
  city: string;
  ask_am: number;
  min_offer_am: number;
  shipping_am: number;
  initial_ask_am: number;
  offer_count: number;
  price_drop_enabled: boolean;
  price_drop_count: number;
  status: string;
  expires_at: number;
  created_at: number;
  images: unknown[];
  seller: ListingSeller;
};
type EditData = {
  listing: ListingDetail;
  fee_am: number;
  transaction_id: string | null;
};
type ListingData = { listing: ListingDetail };
type SellerRemoveData = {
  fee_am: number;
  cancelled_offer_count: number;
  transaction_id: string;
};
type AdminRemoveData = {
  listing: ListingDetail;
  cancelled_offer_count: number;
};
type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};
type LedgerTransactionRow = typeof ledgerTransactions.$inferSelect;

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let sequence = 0;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  seller = createKycUser(harness.client, { email: "lifecycle-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  postWelcomeBonus(harness.client, seller.id, 100_000);
  postBuyAmSetup(harness.client, seller.id, 50_000);
});

afterEach(() => {
  harness.cleanup();
});

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

function newKey(): string {
  return harness.crypto.randomUuid();
}

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  const expiresAt =
    overrides.expiresAt ?? (overrides.status === "EXPIRED" ? harness.clock.now() - 1 : undefined);
  return createListingRow(harness.client, {
    seller,
    category: "cat_electronique",
    ...overrides,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
}

function readListing(id: string): ListingRow | undefined {
  return harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
}

function readOffers(listingId: string): OfferRow[] {
  return harness.client.db
    .select()
    .from(offers)
    .where(eq(offers.listingId, listingId))
    .all()
    .sort((left, right) => left.id.localeCompare(right.id));
}

function balances(userId: string) {
  return getWalletBalances(harness.client, userId);
}

function createFundedBuyer(amountMad = 50_000): UserRow {
  const buyer = createKycUser(harness.client, {
    email: `${nextId("lifecycle-buyer")}@example.com`,
  });
  postWelcomeBonus(harness.client, buyer.id, 100_000);
  postBuyAmSetup(harness.client, buyer.id, amountMad);
  return buyer;
}

function createSellerWithAm(availableAm: number): {
  user: UserRow;
  session: AuthSessionCookies;
} {
  const user = createKycUser(harness.client, {
    email: `${nextId("lifecycle-poor-seller")}@example.com`,
  });
  postWelcomeBonus(harness.client, user.id, 100_000);
  postBuyAmSetup(harness.client, user.id, availableAm + 100);
  expect(balances(user.id).amAvailable).toBe(availableAm);
  return { user, session: createAuthSession(harness, user) };
}

function createHeldBuyerOffer(
  listing: ListingRow,
  options: { buyer?: UserRow; amount?: number } = {},
): { buyer: UserRow; offer: OfferRow } {
  const buyer = options.buyer ?? createFundedBuyer();
  const offer = createOffer(harness.client, {
    listing,
    buyer,
    ...(options.amount === undefined ? {} : { amount: options.amount }),
  });
  postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
  return { buyer, offer };
}

/**
 * Create a pending seller counter on top of a buyer offer that already holds its full
 * offer amount plus shipping. A pending counter adds no hold of its own: the positive
 * difference is only added when the buyer accepts the counter (PLAN §4.4, M5-04).
 */
function createPendingSellerCounter(
  listing: ListingRow,
  parent: OfferRow,
  amount?: number,
): OfferRow {
  return createOffer(harness.client, {
    listing,
    parentOffer: parent,
    ...(amount === undefined ? {} : { amount }),
  });
}

/**
 * Insert an order without touching the listing. This is a precondition for the
 * "a listing with any order row cannot be removed" guard: the real factory marks the
 * listing SOLD, which would hide the order-specific check behind the status guard.
 * Every column respects the schema constraints.
 */
function insertOrderRow(listing: ListingRow): void {
  const buyer = createKycUser(harness.client, {
    email: `${nextId("lifecycle-order-buyer")}@example.com`,
  });
  harness.client.db
    .insert(orders)
    .values({
      id: harness.crypto.randomUuid(),
      listingId: listing.id,
      offerId: null,
      buyerId: buyer.id,
      sellerId: listing.sellerId,
      itemPriceAm: listing.askAm,
      shippingAm: listing.shippingAm,
      totalAm: listing.askAm + listing.shippingAm,
      feeAm: 200,
      status: "FUNDED",
      shippingAddressJson: JSON.stringify({
        full_name: "Acheteur Test",
        phone: "+212600000000",
        line1: "12 Rue des Tests",
        line2: "",
        city: "Casablanca",
        postal_code: "20000",
        country: "MA",
      }),
      shipByAt: harness.clock.now() + 3 * DAY_MS,
    })
    .run();
}

type MutationOptions = {
  body?: unknown;
  key?: string | null;
  csrf?: string | null;
  origin?: string;
  cookies?: Record<string, string | undefined>;
};

async function mutate(
  method: "PATCH" | "POST" | "DELETE",
  path: string,
  auth: AuthSessionCookies | null,
  options: MutationOptions = {},
): Promise<Response> {
  const idempotencyKey = options.key === undefined ? newKey() : options.key;
  const csrf = options.csrf === undefined ? (auth?.csrfToken ?? null) : options.csrf;
  const cookies = options.cookies ?? auth?.cookies;
  const headers: Record<string, string> = {};
  if (idempotencyKey !== null) {
    headers["Idempotency-Key"] = idempotencyKey;
  }

  const requestOptions: RequestOptions = {
    method,
    headers,
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.body === undefined ? {} : { json: options.body }),
  };
  return request(harness.app, path, requestOptions);
}

function patchListing(
  listingId: string,
  body: unknown,
  auth: AuthSessionCookies | null = sellerSession,
  options: MutationOptions = {},
): Promise<Response> {
  return mutate("PATCH", `/api/v1/listings/${listingId}`, auth, { ...options, body });
}

function pauseListing(
  listingId: string,
  auth: AuthSessionCookies | null = sellerSession,
  options: MutationOptions = {},
): Promise<Response> {
  return mutate("POST", `/api/v1/listings/${listingId}/pause`, auth, options);
}

function resumeListing(
  listingId: string,
  auth: AuthSessionCookies | null = sellerSession,
  options: MutationOptions = {},
): Promise<Response> {
  return mutate("POST", `/api/v1/listings/${listingId}/resume`, auth, options);
}

function removeListing(
  listingId: string,
  auth: AuthSessionCookies | null = sellerSession,
  options: MutationOptions = {},
): Promise<Response> {
  return mutate("DELETE", `/api/v1/listings/${listingId}`, auth, options);
}

function adminRemoveListing(
  listingId: string,
  body: unknown,
  auth: AuthSessionCookies | null,
  options: MutationOptions = {},
): Promise<Response> {
  return mutate("POST", `/api/v1/admin/listings/${listingId}/remove`, auth, {
    ...options,
    body,
  });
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

async function dataOf<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: T };
  return body.data;
}

async function bodyOf(response: Response): Promise<unknown> {
  expect(response.status).toBe(200);
  return response.json();
}

function transactionsOfType(type: string): LedgerTransactionRow[] {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, type))
    .all();
}

function transactionsForReference(referenceId: string): LedgerTransactionRow[] {
  return harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, referenceId))
    .all();
}

function expectSumZero(transactionId: string): void {
  const lines = ledgerLinesForTransaction(harness.client, transactionId);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(0);
}

function expectAmFee(transactionId: string, userId: string, amount: number): void {
  const lines = ledgerLinesForTransaction(harness.client, transactionId);
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "USER",
    ownerId: userId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount: -amount,
  });
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_REVENUE",
    currency: "AM",
    amount,
  });
  expectSumZero(transactionId);
}

function expectHoldRelease(transactionId: string, buyerId: string, amount: number): void {
  const lines = ledgerLinesForTransaction(harness.client, transactionId);
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount,
  });
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_HELD",
    currency: "AM",
    amount: -amount,
  });
  expectSumZero(transactionId);
}

function expectFeeCredit(transactionId: string, buyerId: string): void {
  const lines = ledgerLinesForTransaction(harness.client, transactionId);
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "PLATFORM",
    ownerId: "PLATFORM",
    accountKind: "PLATFORM_AM_REVENUE",
    currency: "AM",
    amount: -FEE_CREDIT,
  });
  expect(lines).toContainEqual({
    id: expect.any(String),
    ownerType: "USER",
    ownerId: buyerId,
    accountKind: "USER_AM_AVAILABLE",
    currency: "AM",
    amount: FEE_CREDIT,
  });
  expectSumZero(transactionId);
}

function expectUniqueTransaction(referenceId: string, type: string): LedgerTransactionRow {
  const rows = transactionsForReference(referenceId).filter(
    (transaction) => transaction.type === type,
  );
  expect(rows).toHaveLength(1);
  const transaction = rows[0];
  if (transaction === undefined) {
    throw new Error(`Missing ${type} transaction for ${referenceId}`);
  }
  return transaction;
}

function expectLedgerBalanced(): void {
  const rows = harness.client.sqlite
    .prepare(
      `SELECT t.id AS id, COALESCE(SUM(e.amount), 0) AS total
       FROM ledger_transactions t
       LEFT JOIN ledger_entries e ON e.transaction_id = t.id
       GROUP BY t.id`,
    )
    .all() as Array<{ id: string; total: number }>;
  for (const row of rows) {
    expect(row.total, `transaction ${row.id} must sum to zero`).toBe(0);
  }
}

function expectNoNegativeUserBalances(): void {
  const rows = harness.client.sqlite
    .prepare(
      `SELECT a.owner_id AS owner_id, a.kind AS kind, COALESCE(SUM(e.amount), 0) AS total
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       WHERE a.owner_type = 'USER'
       GROUP BY a.id`,
    )
    .all() as Array<{ owner_id: string; kind: string; total: number }>;
  for (const row of rows) {
    expect(row.total, `${row.owner_id} ${row.kind} must not be negative`).toBeGreaterThanOrEqual(0);
  }
}

function expectListingDetail(listing: ListingDetail): void {
  expect(Object.keys(listing).sort()).toEqual(DETAIL_KEYS);
  expect(typeof listing.id).toBe("string");
  expect(typeof listing.status).toBe("string");
  expect(Number.isInteger(listing.ask_am)).toBe(true);
  expect(Number.isInteger(listing.min_offer_am)).toBe(true);
  expect(Number.isInteger(listing.shipping_am)).toBe(true);
  expect(Number.isInteger(listing.initial_ask_am)).toBe(true);
  expect(typeof listing.price_drop_enabled).toBe("boolean");
  expect(typeof listing.price_drop_count).toBe("number");
}

describe("PATCH /api/v1/listings/:id free edits", () => {
  it.each([
    ["title", { title: "Nouveau titre de l'annonce" }, "title", "Nouveau titre de l'annonce"],
    [
      "description",
      { description: "Une description entièrement réécrite pour cette annonce." },
      "description",
      "Une description entièrement réécrite pour cette annonce.",
    ],
    ["city", { city: "Rabat" }, "city", "Rabat"],
  ] as const)(
    "updates %s for free with no ledger transaction",
    async (_label, body, field, value) => {
      const listing = addListing();
      const ledgerBefore = countRows(harness.client, "ledger_transactions");
      const balanceBefore = balances(seller.id);

      const data = await dataOf<EditData>(await patchListing(listing.id, body));

      expect(Object.keys(data).sort()).toEqual(["fee_am", "listing", "transaction_id"]);
      expect(data.fee_am).toBe(0);
      expect(data.transaction_id).toBeNull();
      expectListingDetail(data.listing);
      expect(data.listing[field]).toBe(value);
      expect(data.listing.status).toBe("ACTIVE");
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
      expect(balances(seller.id)).toEqual(balanceBefore);
      expect(readListing(listing.id)?.[field]).toBe(value);
      expect(transactionsForReference(listing.id)).toHaveLength(0);
    },
  );

  it("allows a free edit with zero available AM", async () => {
    const broke = createKycUser(harness.client, {
      email: "lifecycle-free-broke@example.com",
    });
    const session = createAuthSession(harness, broke);
    const listing = addListing({ seller: broke });
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<EditData>(await patchListing(listing.id, { city: "Fès" }, session));

    expect(data.fee_am).toBe(0);
    expect(data.transaction_id).toBeNull();
    expect(data.listing.city).toBe("Fès");
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("edits a PAUSED listing for free and keeps it PAUSED", async () => {
    const listing = addListing({ status: "PAUSED" });
    const data = await dataOf<EditData>(
      await patchListing(listing.id, { title: "Annonce en pause modifiée" }),
    );

    expect(data.fee_am).toBe(0);
    expect(data.listing.status).toBe("PAUSED");
    expect(readListing(listing.id)?.status).toBe("PAUSED");
  });
});

describe("PATCH /api/v1/listings/:id material edits", () => {
  const materialCases: ReadonlyArray<
    readonly [string, Record<string, unknown>, (listing: ListingDetail) => void]
  > = [
    [
      "ask_am",
      { ask_am: 45_000 },
      (listing) => {
        expect(listing.ask_am).toBe(45_000);
        expect(listing.initial_ask_am).toBe(45_000);
        expect(listing.price_drop_count).toBe(0);
      },
    ],
    [
      "min_offer_am",
      { min_offer_am: 26_000 },
      (listing) => expect(listing.min_offer_am).toBe(26_000),
    ],
    ["shipping_am", { shipping_am: 4_000 }, (listing) => expect(listing.shipping_am).toBe(4_000)],
    [
      "category_id",
      { category_id: "cat_mode" },
      (listing) => expect(listing.category.id).toBe("cat_mode"),
    ],
    ["condition", { condition: "NEUF" }, (listing) => expect(listing.condition).toBe("NEUF")],
    [
      "price_drop_enabled",
      { price_drop_enabled: true },
      (listing) => expect(listing.price_drop_enabled).toBe(true),
    ],
  ];

  it.each(materialCases)(
    "charges exactly one 2 AM EDIT_FEE for a %s change",
    async (_field, body, assertUpdated) => {
      const listing = addListing();
      const ledgerBefore = countRows(harness.client, "ledger_transactions");
      const balanceBefore = balances(seller.id);

      const data = await dataOf<EditData>(await patchListing(listing.id, body));

      expect(Object.keys(data).sort()).toEqual(["fee_am", "listing", "transaction_id"]);
      expect(data.fee_am).toBe(MATERIAL_EDIT_FEE);
      expect(data.transaction_id).toMatch(UUID_RE);
      expectListingDetail(data.listing);
      assertUpdated(data.listing);
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 1);

      const transaction = expectUniqueTransaction(listing.id, "EDIT_FEE");
      expect(transaction.id).toBe(data.transaction_id);
      expect(transaction.referenceType).toBe("LISTING");
      expectAmFee(transaction.id, seller.id, MATERIAL_EDIT_FEE);
      expect(balances(seller.id)).toEqual({
        mad: balanceBefore.mad,
        amAvailable: balanceBefore.amAvailable - MATERIAL_EDIT_FEE,
        amHeld: balanceBefore.amHeld,
      });
      expectLedgerBalanced();
      expectNoNegativeUserBalances();
    },
  );

  it("charges one flat fee when several material fields change together", async () => {
    const listing = addListing();
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<EditData>(
      await patchListing(listing.id, {
        ask_am: 46_000,
        min_offer_am: 23_000,
        shipping_am: 5_000,
        condition: "USAGE",
      }),
    );

    expect(data.fee_am).toBe(MATERIAL_EDIT_FEE);
    expect(data.listing.ask_am).toBe(46_000);
    expect(data.listing.min_offer_am).toBe(23_000);
    expect(data.listing.shipping_am).toBe(5_000);
    expect(data.listing.condition).toBe("USAGE");
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 1);
    expect(
      transactionsForReference(listing.id).filter((tx) => tx.type === "EDIT_FEE"),
    ).toHaveLength(1);
  });

  it("does not charge when a material field is sent with its current value", async () => {
    const listing = addListing();
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const balanceBefore = balances(seller.id);

    const data = await dataOf<EditData>(
      await patchListing(listing.id, {
        title: "Titre modifié sans frais",
        shipping_am: listing.shippingAm,
      }),
    );

    expect(data.fee_am).toBe(0);
    expect(data.transaction_id).toBeNull();
    expect(data.listing.title).toBe("Titre modifié sans frais");
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(balances(seller.id)).toEqual(balanceBefore);
    expect(transactionsForReference(listing.id)).toHaveLength(0);
  });

  it("resets the price-drop baseline only when the ask changes", async () => {
    const listing = addListing({
      initialAskAm: 50_000,
      askAm: 48_000,
      minOfferAm: 25_000,
    });

    const shippingEdit = await dataOf<EditData>(
      await patchListing(listing.id, { shipping_am: 3_500 }),
    );
    expect(shippingEdit.fee_am).toBe(MATERIAL_EDIT_FEE);
    expect(shippingEdit.listing.initial_ask_am).toBe(50_000);
    expect(shippingEdit.listing.ask_am).toBe(48_000);
    expect(shippingEdit.listing.price_drop_count).toBe(20);

    const askEdit = await dataOf<EditData>(await patchListing(listing.id, { ask_am: 47_000 }));
    expect(askEdit.fee_am).toBe(MATERIAL_EDIT_FEE);
    expect(askEdit.listing.ask_am).toBe(47_000);
    expect(askEdit.listing.initial_ask_am).toBe(47_000);
    expect(askEdit.listing.price_drop_count).toBe(0);
    expect(readListing(listing.id)).toMatchObject({
      askAm: 47_000,
      initialAskAm: 47_000,
    });
  });

  it("leaves existing offers and their holds untouched", async () => {
    const listing = addListing();
    const { buyer, offer } = createHeldBuyerOffer(listing);
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const offerBefore = readOffers(listing.id);

    const data = await dataOf<EditData>(await patchListing(listing.id, { ask_am: 37_000 }));

    expect(data.fee_am).toBe(MATERIAL_EDIT_FEE);
    expect(data.listing.ask_am).toBe(37_000);
    expect(data.listing.offer_count).toBe(0);
    expect(readOffers(listing.id)).toEqual(offerBefore);
    expect(readOffers(listing.id)[0]).toMatchObject({
      id: offer.id,
      status: "PENDING",
      amountAm: offer.amountAm,
      shippingAm: offer.shippingAm,
    });
    expect(balances(buyer.id)).toEqual(buyerBefore);
    expect(balances(seller.id)).toEqual({
      mad: sellerBefore.mad,
      amAvailable: sellerBefore.amAvailable - MATERIAL_EDIT_FEE,
      amHeld: sellerBefore.amHeld,
    });
    expect(
      transactionsForReference(listing.id).filter((tx) => tx.type === "EDIT_FEE"),
    ).toHaveLength(1);
  });

  const invalidCases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["empty body", {}],
    ["title shorter than 5", { title: "Vélo" }],
    ["description shorter than 20", { description: "Trop court." }],
    ["unknown city", { city: "Paris" }],
    ["unknown condition", { condition: "NEUF_COMME" }],
    ["ask below the existing minimum floor", { ask_am: 60_000 }],
    ["minimum offer below the floor", { min_offer_am: 20_000 }],
    ["negative shipping", { shipping_am: -100 }],
    ["fractional ask", { ask_am: 50_000.5 }],
    ["unknown category", { category_id: "cat_missing" }],
  ];

  it.each(invalidCases)(
    "rejects invalid input (%s) with 422 and no fee or state change",
    async (_label, body) => {
      const listing = addListing();
      const before = readListing(listing.id);
      const ledgerBefore = countRows(harness.client, "ledger_transactions");
      const balanceBefore = balances(seller.id);

      await expectError(await patchListing(listing.id, body), 422, "VALIDATION_ERROR");

      expect(readListing(listing.id)).toEqual(before);
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
      expect(balances(seller.id)).toEqual(balanceBefore);
    },
  );

  it("rejects a material edit with 199 minor and leaves the listing unchanged", async () => {
    const poor = createSellerWithAm(199);
    const listing = addListing({ seller: poor.user });
    const before = readListing(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    await expectError(
      await patchListing(listing.id, { ask_am: 45_000 }, poor.session),
      409,
      "INSUFFICIENT_FUNDS",
    );

    expect(readListing(listing.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(transactionsForReference(listing.id)).toHaveLength(0);
    expect(balances(poor.user.id).amAvailable).toBe(199);
  });

  it.each(["SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects edits on a %s listing with 409 and changes nothing",
    async (status) => {
      const listing = addListing({ status });
      const before = readListing(listing.id);
      const ledgerBefore = countRows(harness.client, "ledger_transactions");

      await expectError(
        await patchListing(listing.id, { title: "Titre interdit sur cet état" }),
        409,
        "CONFLICT",
      );

      expect(readListing(listing.id)).toEqual(before);
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    },
  );

  it("returns 404 for an unknown listing", async () => {
    await expectError(
      await patchListing("listing_missing", { title: "Titre sur une annonce absente" }),
      404,
      "NOT_FOUND",
    );
  });
});

describe("PATCH /api/v1/listings/:id idempotency", () => {
  it("replays the stored 200 without a second edit fee", async () => {
    const listing = addListing();
    const key = newKey();
    const body = { ask_am: 45_000 };
    const first = await patchListing(listing.id, body, sellerSession, { key });
    const firstBody = await bodyOf(first);
    const ledgerAfterFirst = countRows(harness.client, "ledger_transactions");
    const balanceAfterFirst = balances(seller.id);

    const replay = await patchListing(listing.id, body, sellerSession, { key });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterFirst);
    expect(balances(seller.id)).toEqual(balanceAfterFirst);
    expect(
      transactionsForReference(listing.id).filter((tx) => tx.type === "EDIT_FEE"),
    ).toHaveLength(1);
  });

  it("rejects the same key with a different payload as 409 IDEMPOTENCY_CONFLICT", async () => {
    const listing = addListing();
    const key = newKey();
    const first = await patchListing(listing.id, { ask_am: 45_000 }, sellerSession, { key });
    expect(first.status).toBe(200);
    const ledgerAfterFirst = countRows(harness.client, "ledger_transactions");

    await expectError(
      await patchListing(listing.id, { shipping_am: 3_500 }, sellerSession, { key }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    expect(readListing(listing.id)).toMatchObject({ askAm: 45_000, shippingAm: 3_000 });
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterFirst);
    expect(
      transactionsForReference(listing.id).filter((tx) => tx.type === "EDIT_FEE"),
    ).toHaveLength(1);
  });

  it("rejects a missing or malformed key with 422 and no edit", async () => {
    const listing = addListing();
    const before = readListing(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    await expectError(
      await patchListing(listing.id, { ask_am: 45_000 }, sellerSession, { key: null }),
      422,
      "VALIDATION_ERROR",
    );
    await expectError(
      await patchListing(listing.id, { ask_am: 45_000 }, sellerSession, { key: "not-a-uuid" }),
      422,
      "VALIDATION_ERROR",
    );

    expect(readListing(listing.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });
});

describe("POST /api/v1/listings/:id/pause", () => {
  it("pauses an ACTIVE listing for free and keeps pending offers", async () => {
    const listing = addListing();
    const { buyer, offer } = createHeldBuyerOffer(listing);
    const buyerBefore = balances(buyer.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<ListingData>(await pauseListing(listing.id));

    expect(data.listing.status).toBe("PAUSED");
    expect(readListing(listing.id)?.status).toBe("PAUSED");
    expect(readOffers(listing.id)).toHaveLength(1);
    expect(readOffers(listing.id)[0]).toMatchObject({ id: offer.id, status: "PENDING" });
    expect(balances(buyer.id)).toEqual(buyerBefore);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it.each(["PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects pause from %s with 409 and no state change",
    async (status) => {
      const listing = addListing({ status });
      const before = readListing(listing.id);

      await expectError(await pauseListing(listing.id), 409, "CONFLICT");

      expect(readListing(listing.id)).toEqual(before);
    },
  );

  it("returns 404 for an unknown listing", async () => {
    await expectError(await pauseListing("listing_missing"), 404, "NOT_FOUND");
  });

  it("replays the stored 200 with the same key", async () => {
    const listing = addListing();
    const key = newKey();
    const first = await pauseListing(listing.id, sellerSession, { key });
    const firstBody = await bodyOf(first);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const replay = await pauseListing(listing.id, sellerSession, { key });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(readListing(listing.id)?.status).toBe("PAUSED");
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });
});

describe("POST /api/v1/listings/:id/resume", () => {
  it("resumes a PAUSED listing with a future expiry for free", async () => {
    const listing = addListing({ status: "PAUSED" });
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<ListingData>(await resumeListing(listing.id));

    expect(data.listing.status).toBe("ACTIVE");
    expect(readListing(listing.id)?.status).toBe("ACTIVE");
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it.each([
    ["expiry equal to now", 0],
    ["expiry in the past", -1],
  ] as const)("rejects a PAUSED listing with %s", async (_label, offset) => {
    const now = harness.clock.now();
    const listing = addListing({
      status: "PAUSED",
      expiresAt: now + offset,
    });
    const before = readListing(listing.id);
    if (before === undefined) {
      throw new Error(`expected listing ${listing.id} to exist`);
    }
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const balanceBefore = balances(seller.id);

    await expectError(await resumeListing(listing.id), 409, "CONFLICT");

    // The lazy sweep runs before the handler, so the listing is EXPIRED by the
    // time resume rejects it. The rejection is still a conflict and charges nothing.
    expect(readListing(listing.id)).toMatchObject({
      ...before,
      status: "EXPIRED",
      updatedAt: now,
    });
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(balances(seller.id)).toEqual(balanceBefore);
  });

  it.each(["ACTIVE", "SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects resume from %s with 409 and no state change",
    async (status) => {
      const listing = addListing({ status });
      const before = readListing(listing.id);

      await expectError(await resumeListing(listing.id), 409, "CONFLICT");

      expect(readListing(listing.id)).toEqual(before);
    },
  );

  it("returns 404 for an unknown listing", async () => {
    await expectError(await resumeListing("listing_missing"), 404, "NOT_FOUND");
  });

  it("replays the stored 200 with the same key", async () => {
    const listing = addListing({ status: "PAUSED" });
    const key = newKey();
    const first = await resumeListing(listing.id, sellerSession, { key });
    const firstBody = await bodyOf(first);

    const replay = await resumeListing(listing.id, sellerSession, { key });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(readListing(listing.id)?.status).toBe("ACTIVE");
  });
});

function listingService() {
  return createListingService({
    client: harness.client,
    clock: harness.clock,
    config: harness.config,
    crypto: harness.crypto,
  });
}

function expectServiceAppError(run: () => unknown, code: ErrorCode): AppError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AppError);
  if (!(thrown instanceof AppError)) {
    throw new Error("Expected an AppError");
  }
  expect(thrown.code).toBe(code);
  return thrown;
}

describe("ListingService.getRemovalQuote", () => {
  it("returns NOT_FOUND (404) for an unknown listing", () => {
    expectServiceAppError(
      () => listingService().getRemovalQuote(seller.id, "listing_missing"),
      "NOT_FOUND",
    );
  });

  it("returns FORBIDDEN (403) for a non-owner without changing the listing", () => {
    const listing = addListing();
    const otherSeller = createKycUser(harness.client, {
      email: `${nextId("quote-other-seller")}@example.com`,
    });
    const before = readListing(listing.id);

    expectServiceAppError(
      () => listingService().getRemovalQuote(otherSeller.id, listing.id),
      "FORBIDDEN",
    );

    expect(readListing(listing.id)).toEqual(before);
  });

  it("returns CONFLICT (409) for a SOLD listing", () => {
    const listing = addListing({ status: "SOLD" });

    expectServiceAppError(
      () => listingService().getRemovalQuote(seller.id, listing.id),
      "CONFLICT",
    );
    expect(readListing(listing.id)?.status).toBe("SOLD");
  });

  it("returns CONFLICT (409) when any order row blocks removal", () => {
    const listing = addListing();
    insertOrderRow(listing);
    const before = readListing(listing.id);

    expectServiceAppError(
      () => listingService().getRemovalQuote(seller.id, listing.id),
      "CONFLICT",
    );

    expect(readListing(listing.id)).toEqual(before);
  });

  it("quotes 2 AM with no pending offers and does not mutate state", () => {
    const listing = addListing();
    const service = listingService();
    const listingBefore = readListing(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    expect(service.getRemovalQuote(seller.id, listing.id)).toEqual({
      fee_am: REMOVAL_FEE_NO_PENDING,
      cancelled_offer_count: 0,
    });
    expect(service.getRemovalQuote(seller.id, listing.id)).toEqual({
      fee_am: REMOVAL_FEE_NO_PENDING,
      cancelled_offer_count: 0,
    });

    expect(readListing(listing.id)).toEqual(listingBefore);
    expect(readOffers(listing.id)).toEqual([]);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("quotes 10 AM and counts every pending buyer offer", () => {
    const listing = addListing();
    const first = createHeldBuyerOffer(listing);
    const second = createHeldBuyerOffer(listing);
    const service = listingService();
    const offersBefore = readOffers(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const firstHoldBefore = balances(first.buyer.id);
    const secondHoldBefore = balances(second.buyer.id);

    expect(service.getRemovalQuote(seller.id, listing.id)).toEqual({
      fee_am: REMOVAL_FEE_PENDING,
      cancelled_offer_count: 2,
    });

    expect(readOffers(listing.id)).toEqual(offersBefore);
    expect(balances(first.buyer.id)).toEqual(firstHoldBefore);
    expect(balances(second.buyer.id)).toEqual(secondHoldBefore);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("quotes 10 AM for a pending seller counter", () => {
    const listing = addListing();
    const { offer: parent } = createHeldBuyerOffer(listing);
    const counter = createPendingSellerCounter(listing, parent);
    const offersBefore = readOffers(listing.id);

    expect(listingService().getRemovalQuote(seller.id, listing.id)).toEqual({
      fee_am: REMOVAL_FEE_PENDING,
      cancelled_offer_count: 1,
    });

    expect(readOffers(listing.id)).toEqual(offersBefore);
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: parent.id, status: "COUNTERED" }),
    );
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: counter.id, status: "PENDING" }),
    );
  });

  it("counts mixed pending buyer offers and counters and ignores rejected offers", () => {
    const listing = addListing();
    const simple = createHeldBuyerOffer(listing);
    const { offer: parent } = createHeldBuyerOffer(listing);
    const counter = createPendingSellerCounter(listing, parent);
    const rejected = createOffer(harness.client, {
      listing,
      buyer: createFundedBuyer(),
      status: "REJECTED",
    });
    const offersBefore = readOffers(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    expect(listingService().getRemovalQuote(seller.id, listing.id)).toEqual({
      fee_am: REMOVAL_FEE_PENDING,
      cancelled_offer_count: 2,
    });

    expect(readOffers(listing.id)).toEqual(offersBefore);
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: simple.offer.id, status: "PENDING" }),
    );
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: parent.id, status: "COUNTERED" }),
    );
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: counter.id, status: "PENDING" }),
    );
    expect(readOffers(listing.id)).toContainEqual(
      expect.objectContaining({ id: rejected.id, status: "REJECTED" }),
    );
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });
});

describe("DELETE /api/v1/listings/:id", () => {
  it.each(["ACTIVE", "PAUSED"] as const)(
    "removes a %s listing with no pending offers for 2 AM",
    async (status) => {
      const listing = addListing({ status });
      const ledgerBefore = countRows(harness.client, "ledger_transactions");
      const balanceBefore = balances(seller.id);
      const now = harness.clock.now();

      const data = await dataOf<SellerRemoveData>(await removeListing(listing.id));

      expect(Object.keys(data).sort()).toEqual([
        "cancelled_offer_count",
        "fee_am",
        "transaction_id",
      ]);
      expect(data.fee_am).toBe(REMOVAL_FEE_NO_PENDING);
      expect(data.cancelled_offer_count).toBe(0);
      expect(data.transaction_id).toMatch(UUID_RE);

      expect(readListing(listing.id)).toMatchObject({
        status: "REMOVED",
        removedAt: now,
        removalReason: null,
      });
      expect(balances(seller.id)).toEqual({
        mad: balanceBefore.mad,
        amAvailable: balanceBefore.amAvailable - REMOVAL_FEE_NO_PENDING,
        amHeld: balanceBefore.amHeld,
      });
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 1);

      const transaction = expectUniqueTransaction(listing.id, "REMOVAL_FEE");
      expect(transaction.id).toBe(data.transaction_id);
      expect(transaction.referenceType).toBe("LISTING");
      expectAmFee(transaction.id, seller.id, REMOVAL_FEE_NO_PENDING);
      expectLedgerBalanced();
      expectNoNegativeUserBalances();
    },
  );

  it("charges 10 AM and cancels every pending buyer offer with a full release and 1 AM credit", async () => {
    const listing = addListing();
    const first = createHeldBuyerOffer(listing);
    const second = createHeldBuyerOffer(listing);
    const firstBefore = balances(first.buyer.id);
    const secondBefore = balances(second.buyer.id);
    const sellerBefore = balances(seller.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<SellerRemoveData>(await removeListing(listing.id));

    expect(data.fee_am).toBe(REMOVAL_FEE_PENDING);
    expect(data.cancelled_offer_count).toBe(2);
    expect(readListing(listing.id)?.status).toBe("REMOVED");

    for (const entry of [first, second]) {
      const row = harness.client.db
        .select()
        .from(offers)
        .where(eq(offers.id, entry.offer.id))
        .get();
      expect(row?.status).toBe("CANCELLED");
      const hold = entry.offer.amountAm + entry.offer.shippingAm;
      const release = expectUniqueTransaction(entry.offer.id, "OFFER_HOLD_RELEASE");
      expect(release.referenceType).toBe("OFFER");
      expectHoldRelease(release.id, entry.buyer.id, hold);
      const credit = expectUniqueTransaction(entry.offer.id, "FEE_CREDIT");
      expect(credit.referenceType).toBe("OFFER");
      expectFeeCredit(credit.id, entry.buyer.id);
    }

    expect(balances(first.buyer.id)).toEqual({
      mad: firstBefore.mad,
      amAvailable:
        firstBefore.amAvailable + first.offer.amountAm + first.offer.shippingAm + FEE_CREDIT,
      amHeld: firstBefore.amHeld - (first.offer.amountAm + first.offer.shippingAm),
    });
    expect(balances(second.buyer.id)).toEqual({
      mad: secondBefore.mad,
      amAvailable:
        secondBefore.amAvailable + second.offer.amountAm + second.offer.shippingAm + FEE_CREDIT,
      amHeld: secondBefore.amHeld - (second.offer.amountAm + second.offer.shippingAm),
    });
    expect(getWalletBalances(harness.client, first.buyer.id).amHeld).toBe(0);
    expect(getWalletBalances(harness.client, second.buyer.id).amHeld).toBe(0);
    expect(balances(seller.id).amAvailable).toBe(sellerBefore.amAvailable - REMOVAL_FEE_PENDING);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 5);
    expectLedgerBalanced();
    expectNoNegativeUserBalances();
  });

  it("charges 2 AM when pending offers belong to another listing and leaves them alone", async () => {
    const target = addListing();
    const otherListing = addListing();
    const held = createHeldBuyerOffer(otherListing);
    const otherOffers = readOffers(otherListing.id);
    const otherBuyerBefore = balances(held.buyer.id);
    const sellerBefore = balances(seller.id);

    const data = await dataOf<SellerRemoveData>(await removeListing(target.id));

    expect(data.fee_am).toBe(REMOVAL_FEE_NO_PENDING);
    expect(data.cancelled_offer_count).toBe(0);
    expect(readListing(target.id)?.status).toBe("REMOVED");
    expect(readListing(otherListing.id)?.status).toBe("ACTIVE");
    expect(readOffers(otherListing.id)).toEqual(otherOffers);
    expect(balances(held.buyer.id)).toEqual(otherBuyerBefore);
    expect(balances(seller.id).amAvailable).toBe(sellerBefore.amAvailable - REMOVAL_FEE_NO_PENDING);
  });

  it("charges 10 AM when only a pending seller counter exists and releases the full original hold", async () => {
    const listing = addListing();
    const { buyer, offer: parent } = createHeldBuyerOffer(listing);
    const counter = createPendingSellerCounter(listing, parent);
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const originalHold = parent.amountAm + parent.shippingAm;

    const data = await dataOf<SellerRemoveData>(await removeListing(listing.id));

    expect(data.fee_am).toBe(REMOVAL_FEE_PENDING);
    expect(data.cancelled_offer_count).toBe(1);
    expect(readListing(listing.id)?.status).toBe("REMOVED");

    const parentRow = harness.client.db.select().from(offers).where(eq(offers.id, parent.id)).get();
    const counterRow = harness.client.db
      .select()
      .from(offers)
      .where(eq(offers.id, counter.id))
      .get();
    expect(parentRow?.status).toBe("COUNTERED");
    expect(counterRow?.status).toBe("CANCELLED");

    const release = expectUniqueTransaction(counter.id, "OFFER_HOLD_RELEASE");
    expect(release.referenceType).toBe("OFFER");
    expectHoldRelease(release.id, buyer.id, originalHold);
    const credit = expectUniqueTransaction(counter.id, "FEE_CREDIT");
    expectFeeCredit(credit.id, buyer.id);
    expect(transactionsForReference(parent.id)).toHaveLength(0);

    expect(balances(buyer.id)).toEqual({
      mad: buyerBefore.mad,
      amAvailable: buyerBefore.amAvailable + originalHold + FEE_CREDIT,
      amHeld: buyerBefore.amHeld - originalHold,
    });
    expect(getWalletBalances(harness.client, buyer.id).amHeld).toBe(0);
    expect(balances(seller.id).amAvailable).toBe(sellerBefore.amAvailable - REMOVAL_FEE_PENDING);
    expectLedgerBalanced();
    expectNoNegativeUserBalances();
  });

  it("cancels mixed pending buyer offers and counters and counts both", async () => {
    const listing = addListing();
    const simple = createHeldBuyerOffer(listing);
    const { buyer, offer: parent } = createHeldBuyerOffer(listing);
    const counter = createPendingSellerCounter(listing, parent);
    const alreadyRejected = createOffer(harness.client, {
      listing,
      buyer: createFundedBuyer(),
      status: "REJECTED",
    });
    const simpleBefore = balances(simple.buyer.id);
    const buyerBefore = balances(buyer.id);
    const originalHold = parent.amountAm + parent.shippingAm;

    const data = await dataOf<SellerRemoveData>(await removeListing(listing.id));

    expect(data.fee_am).toBe(REMOVAL_FEE_PENDING);
    expect(data.cancelled_offer_count).toBe(2);
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, simple.offer.id)).get()?.status,
    ).toBe("CANCELLED");
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, parent.id)).get()?.status,
    ).toBe("COUNTERED");
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, counter.id)).get()?.status,
    ).toBe("CANCELLED");
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, alreadyRejected.id)).get()
        ?.status,
    ).toBe("REJECTED");

    expect(getWalletBalances(harness.client, simple.buyer.id).amHeld).toBe(0);
    expect(getWalletBalances(harness.client, buyer.id).amHeld).toBe(0);
    expect(balances(simple.buyer.id).amAvailable).toBe(
      simpleBefore.amAvailable + simple.offer.amountAm + simple.offer.shippingAm + FEE_CREDIT,
    );
    expect(balances(buyer.id).amAvailable).toBe(
      buyerBefore.amAvailable + originalHold + FEE_CREDIT,
    );
    expectLedgerBalanced();
    expectNoNegativeUserBalances();
  });

  it.each(["SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects removal of a %s listing with 409 and no state change",
    async (status) => {
      const listing = addListing({ status });
      const before = readListing(listing.id);
      const ledgerBefore = countRows(harness.client, "ledger_transactions");

      await expectError(await removeListing(listing.id), 409, "CONFLICT");

      expect(readListing(listing.id)).toEqual(before);
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    },
  );

  it("rejects removal when any order row exists and changes nothing", async () => {
    const listing = addListing();
    insertOrderRow(listing);
    const before = readListing(listing.id);
    const offer = createHeldBuyerOffer(listing);
    const offerBefore = readOffers(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const sellerBefore = balances(seller.id);
    const buyerBefore = balances(offer.buyer.id);

    await expectError(await removeListing(listing.id), 409, "CONFLICT");

    expect(readListing(listing.id)).toEqual(before);
    expect(readOffers(listing.id)).toEqual(offerBefore);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(balances(seller.id)).toEqual(sellerBefore);
    expect(balances(offer.buyer.id)).toEqual(buyerBefore);
  });

  it("rejects removal with insufficient funds and touches no offer or hold", async () => {
    const poor = createSellerWithAm(999);
    const listing = addListing({ seller: poor.user });
    const { buyer, offer } = createHeldBuyerOffer(listing);
    const before = readListing(listing.id);
    const offerBefore = readOffers(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(poor.user.id);

    await expectError(await removeListing(listing.id, poor.session), 409, "INSUFFICIENT_FUNDS");

    expect(readListing(listing.id)).toEqual(before);
    expect(readOffers(listing.id)).toEqual(offerBefore);
    expect(readOffers(listing.id)[0]).toMatchObject({ id: offer.id, status: "PENDING" });
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(balances(buyer.id)).toEqual(buyerBefore);
    expect(balances(poor.user.id)).toEqual(sellerBefore);
  });

  it("returns 404 for an unknown listing", async () => {
    await expectError(await removeListing("listing_missing"), 404, "NOT_FOUND");
  });

  it("replays the stored 200 without a second removal fee or cancellation", async () => {
    const listing = addListing();
    const { buyer, offer } = createHeldBuyerOffer(listing);
    const key = newKey();
    const first = await removeListing(listing.id, sellerSession, { key });
    const firstBody = await bodyOf(first);
    const ledgerAfterFirst = countRows(harness.client, "ledger_transactions");
    const buyerAfterFirst = balances(buyer.id);

    const replay = await removeListing(listing.id, sellerSession, { key });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterFirst);
    expect(balances(buyer.id)).toEqual(buyerAfterFirst);
    expect(expectUniqueTransaction(offer.id, "OFFER_HOLD_RELEASE").id).toBeDefined();
    expect(
      transactionsForReference(listing.id).filter((tx) => tx.type === "REMOVAL_FEE"),
    ).toHaveLength(1);
  });
});

describe("POST /api/v1/admin/listings/:id/remove", () => {
  function adminSession(): AuthSessionCookies {
    const admin = createAdmin(harness.client, {
      email: `${nextId("lifecycle-admin")}@example.com`,
    });
    return createAuthSession(harness, admin);
  }

  it.each(["ACTIVE", "PAUSED", "EXPIRED"] as const)(
    "removes a %s listing as admin, trims the reason, writes audit, and charges no seller fee",
    async (status) => {
      const admin = adminSession();
      const listing = addListing({ status });
      const sellerBefore = balances(seller.id);
      const ledgerBefore = countRows(harness.client, "ledger_transactions");
      const now = harness.clock.now();

      const data = await dataOf<AdminRemoveData>(
        await adminRemoveListing(listing.id, { reason: "  Annonce interdite  " }, admin),
      );

      expect(Object.keys(data).sort()).toEqual(["cancelled_offer_count", "listing"]);
      expect(data.cancelled_offer_count).toBe(0);
      expectListingDetail(data.listing);
      expect(data.listing.status).toBe("REMOVED");
      expect(readListing(listing.id)).toMatchObject({
        status: "REMOVED",
        removedAt: now,
        removalReason: "Annonce interdite",
      });
      expect(balances(seller.id)).toEqual(sellerBefore);
      expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
      expect(transactionsOfType("REMOVAL_FEE")).toHaveLength(0);

      const auditRows = harness.client.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entityType, "LISTING"), eq(auditLog.entityId, listing.id)))
        .all();
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.actorId).toBe(admin.userId);
      expect(typeof auditRows[0]?.action).toBe("string");
      expect(auditRows[0]?.action.length).toBeGreaterThan(0);
      const metadata = JSON.parse(auditRows[0]?.metadataJson ?? "{}") as Record<string, unknown>;
      expect(Object.values(metadata)).toContain("Annonce interdite");
    },
  );

  it("cancels pending offers and counters with holds released and 1 AM credits, without a seller fee", async () => {
    const admin = adminSession();
    const listing = addListing();
    const simple = createHeldBuyerOffer(listing);
    const { buyer, offer: parent } = createHeldBuyerOffer(listing);
    const counter = createPendingSellerCounter(listing, parent);
    const simpleBefore = balances(simple.buyer.id);
    const buyerBefore = balances(buyer.id);
    const sellerBefore = balances(seller.id);
    const originalHold = parent.amountAm + parent.shippingAm;
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    const data = await dataOf<AdminRemoveData>(
      await adminRemoveListing(listing.id, { reason: "Retrait administratif" }, admin),
    );

    expect(data.cancelled_offer_count).toBe(2);
    expect(data.listing.status).toBe("REMOVED");
    expect(readListing(listing.id)?.removalReason).toBe("Retrait administratif");
    expect(balances(seller.id)).toEqual(sellerBefore);
    expect(transactionsOfType("REMOVAL_FEE")).toHaveLength(0);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 4);

    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, simple.offer.id)).get()?.status,
    ).toBe("CANCELLED");
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, parent.id)).get()?.status,
    ).toBe("COUNTERED");
    expect(
      harness.client.db.select().from(offers).where(eq(offers.id, counter.id)).get()?.status,
    ).toBe("CANCELLED");

    const simpleRelease = expectUniqueTransaction(simple.offer.id, "OFFER_HOLD_RELEASE");
    expectHoldRelease(
      simpleRelease.id,
      simple.buyer.id,
      simple.offer.amountAm + simple.offer.shippingAm,
    );
    const simpleCredit = expectUniqueTransaction(simple.offer.id, "FEE_CREDIT");
    expectFeeCredit(simpleCredit.id, simple.buyer.id);
    const counterRelease = expectUniqueTransaction(counter.id, "OFFER_HOLD_RELEASE");
    expectHoldRelease(counterRelease.id, buyer.id, originalHold);
    const counterCredit = expectUniqueTransaction(counter.id, "FEE_CREDIT");
    expectFeeCredit(counterCredit.id, buyer.id);

    expect(balances(simple.buyer.id).amAvailable).toBe(
      simpleBefore.amAvailable + simple.offer.amountAm + simple.offer.shippingAm + FEE_CREDIT,
    );
    expect(balances(buyer.id).amAvailable).toBe(
      buyerBefore.amAvailable + originalHold + FEE_CREDIT,
    );
    expect(getWalletBalances(harness.client, buyer.id).amHeld).toBe(0);
    expectLedgerBalanced();
    expectNoNegativeUserBalances();
  });

  it.each([
    ["missing reason", {}],
    ["non-string reason", { reason: 123 }],
    ["reason shorter than 3 after trim", { reason: "ab" }],
    ["whitespace-only reason", { reason: "     " }],
    ["reason longer than 500", { reason: "x".repeat(501) }],
  ] as const)("rejects %s with 422 and changes nothing", async (_label, body) => {
    const admin = adminSession();
    const listing = addListing();
    const before = readListing(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const auditBefore = countRows(harness.client, "audit_log");

    await expectError(await adminRemoveListing(listing.id, body, admin), 422, "VALIDATION_ERROR");

    expect(readListing(listing.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
  });

  it.each(["SOLD", "REMOVED"] as const)(
    "rejects admin removal of a %s listing with 409",
    async (status) => {
      const admin = adminSession();
      const listing = addListing({ status });
      const before = readListing(listing.id);

      await expectError(
        await adminRemoveListing(listing.id, { reason: "Retrait interdit" }, admin),
        409,
        "CONFLICT",
      );

      expect(readListing(listing.id)).toEqual(before);
    },
  );

  it("rejects admin removal when any order row exists", async () => {
    const admin = adminSession();
    const listing = addListing({ status: "EXPIRED" });
    insertOrderRow(listing);
    const before = readListing(listing.id);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");

    await expectError(
      await adminRemoveListing(listing.id, { reason: "Retrait interdit" }, admin),
      409,
      "CONFLICT",
    );

    expect(readListing(listing.id)).toEqual(before);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore);
  });

  it("returns 404 for an unknown listing", async () => {
    const admin = adminSession();
    await expectError(
      await adminRemoveListing("listing_missing", { reason: "Retrait introuvable" }, admin),
      404,
      "NOT_FOUND",
    );
  });

  it("replays the stored 200 without a second audit row or cancellation", async () => {
    const admin = adminSession();
    const listing = addListing();
    const { buyer, offer } = createHeldBuyerOffer(listing);
    const key = newKey();
    const body = { reason: "Retrait idempotent" };
    const first = await adminRemoveListing(listing.id, body, admin, { key });
    const firstBody = await bodyOf(first);
    const ledgerAfterFirst = countRows(harness.client, "ledger_transactions");
    const buyerAfterFirst = balances(buyer.id);
    const auditAfterFirst = countRows(harness.client, "audit_log");

    const replay = await adminRemoveListing(listing.id, body, admin, { key });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterFirst);
    expect(balances(buyer.id)).toEqual(buyerAfterFirst);
    expect(countRows(harness.client, "audit_log")).toBe(auditAfterFirst);
    expect(expectUniqueTransaction(offer.id, "FEE_CREDIT").id).toBeDefined();
  });

  it("rejects the same key with a different reason as 409 IDEMPOTENCY_CONFLICT", async () => {
    const admin = adminSession();
    const listing = addListing();
    const key = newKey();
    const first = await adminRemoveListing(listing.id, { reason: "Première raison" }, admin, {
      key,
    });
    expect(first.status).toBe(200);

    await expectError(
      await adminRemoveListing(listing.id, { reason: "Deuxième raison" }, admin, { key }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    expect(readListing(listing.id)?.removalReason).toBe("Première raison");
    expect(countRows(harness.client, "audit_log")).toBe(1);
  });
});
