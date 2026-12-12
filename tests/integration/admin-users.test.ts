import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  auditLog,
  disputes,
  kycSubmissions,
  ledgerTransactions,
  listings,
  notifications,
  offers,
  orders,
  sessions,
  users,
} from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListingImage,
  createListing as createListingRow,
  createOffer,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  createUser,
  DAY_MS,
  getOutbox,
  type ListingRow,
  type OfferRow,
  ORDER_LIST_ITEM_KEYS,
  type OrderListItem,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  PLATFORM_AM_ESCROW,
  PLATFORM_AM_REVENUE,
  postBuyAmSetup,
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M7-03 admin users contract (manager-pinned, PLAN.md §5.1, §6.1; docs/API.md §11):
// - GET /api/v1/admin/users — Admin only. Query q (case-insensitive substring over
//   name OR email), status in {active,suspended}, kyc_status in
//   {not_submitted,pending,approved,rejected}, page/limit (defaults 1/20, max 50;
//   invalid -> 422 VALIDATION_ERROR). 200 { data: [userSummary], page, limit, total }.
//   userSummary is exactly { id, name, email, role, status, email_verified,
//   kyc_status, created_at, updated_at } with role/status/kyc_status lowercase.
//   PINNED ORDER (tester decision, manager invited a stronger precedent or a
//   contract question instead): created_at desc, id asc tiebreak. This matches the
//   public listings and seller-listings precedents (desc created_at, asc id);
//   admin-ledger accounts use asc owner/kind because they are a chart of accounts,
//   not a recency list, and ledger transactions are also newest-first.
// - GET /api/v1/admin/users/:id — Admin only, unknown -> 404. 200
//   { data: { user, kyc_history, listings, offers, orders, wallet, audit } }.
//   kyc_history items use the GET /admin/kyc item shape (toKycView), newest first,
//   without document_path. listings use the public GET /listings summary shape, all
//   statuses, newest first. offers use the GET /offers list shape for rows where the
//   user is buyer OR seller, newest first. orders use the GET /orders list shape
//   where the user is buyer OR seller, newest first. wallet is exactly
//   { mad_available, am_available, am_held, am_escrow }. audit is
//   { total, recent } over rows where actor_id = user OR (entity_type=USER AND
//   entity_id = user), newest first, recent capped at 20, metadata parsed object
//   or null. No password_hash, session/token value, or document_path anywhere.
// - POST /api/v1/admin/users/:id/suspend — Admin, CSRF, UUID Idempotency-Key
//   (missing/malformed -> 422), body { reason } trimmed 1-200 chars (else 422), in
//   ONE transaction: unknown -> 404, self -> 403 FORBIDDEN, already suspended ->
//   409 CONFLICT; status SUSPENDED; all sessions revoked; seller ACTIVE listings ->
//   PAUSED; pending buyer offers and pending seller counters on the target's
//   listings cancelled with full hold release + 1 AM FEE_CREDIT each (parent stays
//   COUNTERED); the target's own pending buyer offers cancelled with full hold
//   release and 0 credit; pending counters awaiting the target as buyer untouched
//   (normal 50% expiry later); funded orders and open disputes untouched; audit
//   USER_SUSPENDED with metadata { reason } (trimmed); notifications OFFER_REJECTED
//   to each affected buyer (mirrored outbox), none to the sellers of the suspended
//   buyer's offers and no LISTING_PAUSED for the pauses. 200 { data: { user } }.
//   Idempotent replay returns the stored response with no duplicate effects.
// - POST /api/v1/admin/users/:id/unsuspend — Admin, CSRF, UUID Idempotency-Key;
//   unknown -> 404, ACTIVE target -> 409 CONFLICT; sets ACTIVE without resuming
//   listings, reopening offers, or restoring sessions; audit USER_UNSUSPENDED with
//   metadata null. 200 { data: { user } }.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger,
// real sessions/CSRF, and the injected clock. Money-bearing offers, counters,
// orders, and disputes are created through the real API routes; factory rows are
// preconditions only where prior milestone suites use them (read-shape fixtures,
// terminal listing statuses, the funded-by-factory order that is then shipped
// through the API, and audit-log precondition rows for the read aggregation —
// the same direct-insert precondition pattern the notifications pagination tests
// use). No domain, service, or database mock, no sleeps.

const AM = 100;
const FEE_CREDIT = 1 * AM;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const COUNTER_AMOUNT = 45_000;
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const USER_SUMMARY_KEYS = [
  "created_at",
  "email",
  "email_verified",
  "id",
  "kyc_status",
  "name",
  "role",
  "status",
  "updated_at",
].sort();

const KYC_ITEM_KEYS = [
  "document_mime",
  "full_name",
  "id",
  "id_number",
  "id_type",
  "rejection_reason",
  "reviewed_at",
  "reviewed_by",
  "status",
  "submitted_at",
  "user_id",
].sort();

const LISTING_SUMMARY_KEYS = [
  "ask_am",
  "category",
  "city",
  "condition",
  "created_at",
  "expires_at",
  "id",
  "image",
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
].sort();

const OFFER_LIST_KEYS = [
  "amount_am",
  "counter_offer_id",
  "created_at",
  "expires_at",
  "fee_am",
  "hold_am",
  "id",
  "kind",
  "listing_id",
  "listing_title",
  "shipping_am",
  "status",
].sort();

const AUDIT_REQUIRED_KEYS = [
  "action",
  "actor_id",
  "created_at",
  "entity_id",
  "entity_type",
  "id",
  "metadata",
].sort();
// The manager pinned no `ip` field either way for the audit items; accept its
// absence (the pinned shape above) and tolerate the extra key if present.
const AUDIT_ALLOWED_KEYS = [...AUDIT_REQUIRED_KEYS, "ip"].sort();

const WALLET_KEYS = ["am_available", "am_escrow", "am_held", "mad_available"].sort();

const DETAIL_DATA_KEYS = [
  "audit",
  "kyc_history",
  "listings",
  "offers",
  "orders",
  "user",
  "wallet",
].sort();

type UserSummary = {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  email_verified: boolean;
  kyc_status: string;
  created_at: number;
  updated_at: number;
};

type UserListBody = { data: UserSummary[]; page: number; limit: number; total: number };

type KycItem = {
  id: string;
  user_id: string;
  full_name: string;
  id_type: string;
  id_number: string;
  document_mime: string;
  status: string;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  submitted_at: number;
};

type ListingSummaryDto = {
  id: string;
  seller_id: string;
  category: { id: string; slug: string; name_fr: string };
  title: string;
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
  image: { id: string; url: string; mime: string; size_bytes: number; sort_order: number } | null;
  seller: { id: string; name: string };
};

type OfferListItem = {
  id: string;
  listing_id: string;
  listing_title: string;
  kind: string;
  amount_am: number;
  shipping_am: number;
  fee_am: number;
  hold_am: number;
  status: string;
  expires_at: number;
  created_at: number;
  counter_offer_id: string | null;
};

type AuditItem = {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: number;
};

type WalletDetail = {
  mad_available: number;
  am_available: number;
  am_held: number;
  am_escrow: number;
};

type UserDetail = {
  user: UserSummary;
  kyc_history: KycItem[];
  listings: ListingSummaryDto[];
  offers: OfferListItem[];
  orders: OrderListItem[];
  wallet: WalletDetail;
  audit: { total: number; recent: AuditItem[] };
};

type UserDetailBody = { data: UserDetail };

type SuspendBody = { data: { user: UserSummary } };

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type NotificationRow = typeof notifications.$inferSelect;

type ExpectedNotification = { userId: string; type: string; link?: string };

type NotificationSnapshot = {
  notificationIds: Set<string>;
  outboxIds: Set<string>;
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
});

afterEach(() => {
  harness.cleanup();
});

function key(): string {
  return harness.crypto.randomUuid();
}

function sessionFor(user: UserRow): AuthSessionCookies {
  return createAuthSession(harness, user);
}

function makeAdmin(overrides: Partial<Parameters<typeof createAdmin>[1]> = {}): {
  admin: UserRow;
  session: AuthSessionCookies;
} {
  const admin = createAdmin(harness.client, {
    email: "admin-users-admin@example.com",
    ...overrides,
  });
  return { admin, session: sessionFor(admin) };
}

function fundAm(user: UserRow, availableAm: number): void {
  if (!Number.isSafeInteger(availableAm) || availableAm <= 0) {
    throw new RangeError("availableAm must be a positive safe integer");
  }
  postWelcomeBonus(harness.client, user.id, availableAm + AM);
  postBuyAmSetup(harness.client, user.id, availableAm + AM);
  expect(getWalletBalances(harness.client, user.id).amAvailable).toBe(availableAm);
}

function addListing(
  seller: UserRow,
  overrides: Partial<Parameters<typeof createListingRow>[1]> = {},
): ListingRow {
  return createListingRow(harness.client, {
    seller,
    category: "cat_electronique",
    now: harness.clock.now(),
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
    ...overrides,
  });
}

function readUser(id: string): UserRow {
  const row = harness.client.db.select().from(users).where(eq(users.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected user ${id} to exist`);
  }
  return row;
}

function readListing(id: string): ListingRow {
  const row = harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected listing ${id} to exist`);
  }
  return row;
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

function expectedSummary(row: UserRow): UserSummary {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role.toLowerCase(),
    status: row.status.toLowerCase(),
    email_verified: row.emailVerifiedAt !== null,
    kyc_status: row.kycStatus.toLowerCase(),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function expectSummaryShape(summary: UserSummary): void {
  expect(Object.keys(summary).sort()).toEqual(USER_SUMMARY_KEYS);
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
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

async function listUsersRaw(session: AuthSessionCookies, query = ""): Promise<Response> {
  return request(harness.app, `/api/v1/admin/users${query}`, { cookies: session.cookies });
}

async function listUsers(session: AuthSessionCookies, query = ""): Promise<UserListBody> {
  const response = await listUsersRaw(session, query);
  expect(response.status).toBe(200);
  const body = (await response.json()) as UserListBody;
  expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
  for (const item of body.data) {
    expectSummaryShape(item);
  }
  return body;
}

async function getDetailRaw(session: AuthSessionCookies, id: string): Promise<Response> {
  return request(harness.app, `/api/v1/admin/users/${id}`, { cookies: session.cookies });
}

async function getDetail(session: AuthSessionCookies, id: string): Promise<UserDetail> {
  const response = await getDetailRaw(session, id);
  expect(response.status).toBe(200);
  const body = (await response.json()) as UserDetailBody;
  expect(Object.keys(body)).toEqual(["data"]);
  expect(Object.keys(body.data).sort()).toEqual(DETAIL_DATA_KEYS);
  expectSummaryShape(body.data.user);
  return body.data;
}

type SuspendOptions = {
  body?: unknown;
  key?: string | null;
  csrf?: string | null;
};

function postSuspend(
  session: AuthSessionCookies,
  targetId: string,
  options: SuspendOptions = {},
): Promise<Response> {
  const idempotencyKey = options.key === undefined ? key() : options.key;
  const csrf = options.csrf === undefined ? session.csrfToken : options.csrf;
  const headers: Record<string, string> = {};
  if (idempotencyKey !== null) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  return request(harness.app, `/api/v1/admin/users/${targetId}/suspend`, {
    method: "POST",
    cookies: session.cookies,
    ...(csrf === null ? {} : { csrf }),
    headers,
    json:
      options.body === undefined
        ? { reason: "Compte suspendu pour activité frauduleuse" }
        : options.body,
  });
}

function postUnsuspend(
  session: AuthSessionCookies,
  targetId: string,
  options: Omit<SuspendOptions, "body"> = {},
): Promise<Response> {
  const idempotencyKey = options.key === undefined ? key() : options.key;
  const csrf = options.csrf === undefined ? session.csrfToken : options.csrf;
  const headers: Record<string, string> = {};
  if (idempotencyKey !== null) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  return request(harness.app, `/api/v1/admin/users/${targetId}/unsuspend`, {
    method: "POST",
    cookies: session.cookies,
    ...(csrf === null ? {} : { csrf }),
    headers,
  });
}

async function createOfferViaApi(
  buyerSession: AuthSessionCookies,
  listingId: string,
  amountAm = OFFER_AMOUNT,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function counterViaApi(
  sellerSession: AuthSessionCookies,
  offerId: string,
  amountAm = COUNTER_AMOUNT,
): Promise<OfferRow> {
  const response = await request(harness.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function buyNowViaApi(
  buyerSession: AuthSessionCookies,
  listingId: string,
): Promise<OrderRow> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { order: { id: string } } };
  return readOrder(body.data.order.id);
}

async function shipViaApi(sellerSession: AuthSessionCookies, orderId: string): Promise<void> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}/ship`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { carrier: "Amana", tracking_number: `TRK-${orderId}` },
  });
  expect(response.status).toBe(200);
}

async function confirmViaApi(buyerSession: AuthSessionCookies, orderId: string): Promise<void> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}/confirm-delivery`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
  });
  expect(response.status).toBe(200);
}

async function disputeViaApi(
  buyerSession: AuthSessionCookies,
  orderId: string,
): Promise<typeof disputes.$inferSelect> {
  const response = await request(harness.app, `/api/v1/orders/${orderId}/dispute`, {
    method: "POST",
    cookies: buyerSession.cookies,
    csrf: buyerSession.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { reason: "DAMAGED", description: "Article reçu endommagé et inutilisable." },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { dispute: { id: string } } };
  const row = harness.client.db
    .select()
    .from(disputes)
    .where(eq(disputes.id, body.data.dispute.id))
    .get();
  if (row === undefined) {
    throw new Error("expected the dispute row to exist");
  }
  return row;
}

function submitKycViaApi(session: AuthSessionCookies, idNumber: string): Promise<string> {
  const form = new FormData();
  form.set("full_name", "Titulaire Détail");
  form.set("id_type", "CIN");
  form.set("id_number", idNumber);
  form.set("document", new File([JPEG_BYTES], "identite-detail.jpg", { type: "image/jpeg" }));
  return request(harness.app, "/api/v1/kyc", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    form,
  }).then(async (response) => {
    expect(response.status).toBe(201);
    const body = (await response.json()) as { data: { id: string } };
    return body.data.id;
  });
}

async function reviewKycViaApi(
  adminSession: AuthSessionCookies,
  submissionId: string,
  action: "approve" | "reject",
  reason?: string,
): Promise<void> {
  const response = await request(harness.app, `/api/v1/admin/kyc/${submissionId}/${action}`, {
    method: "POST",
    cookies: adminSession.cookies,
    csrf: adminSession.csrfToken,
    ...(reason === undefined ? {} : { json: { reason } }),
  });
  expect(response.status).toBe(200);
}

async function triggerSweep(): Promise<void> {
  const response = await request(harness.app, "/api/v1/categories");
  expect(response.status).toBe(200);
}

function balances(userId: string): ReturnType<typeof getWalletBalances> {
  return getWalletBalances(harness.client, userId);
}

function platformBalance(account: typeof PLATFORM_AM_REVENUE): number {
  return Number(createLedgerService(harness.client).getBalance(account));
}

function transactionsForReference(
  referenceId: string,
  type?: string,
): Array<typeof ledgerTransactions.$inferSelect> {
  const rows = harness.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.referenceId, referenceId))
    .all();
  return type === undefined ? rows : rows.filter((row) => row.type === type);
}

function expectHoldRelease(referenceId: string, buyerId: string, holdAm: number): void {
  const releases = transactionsForReference(referenceId, "OFFER_HOLD_RELEASE");
  expect(releases, `one OFFER_HOLD_RELEASE for ${referenceId}`).toHaveLength(1);
  const release = releases[0];
  if (release === undefined) {
    throw new Error("expected an OFFER_HOLD_RELEASE transaction");
  }
  expect(release.referenceType).toBe("OFFER");
  expect(release.referenceId).toBe(referenceId);
  const lines = ledgerLinesForTransaction(harness.client, release.id);
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual(
    expect.objectContaining({
      ownerType: "USER",
      ownerId: buyerId,
      accountKind: "USER_AM_AVAILABLE",
      currency: "AM",
      amount: holdAm,
    }),
  );
  expect(lines).toContainEqual(
    expect.objectContaining({
      ownerType: "USER",
      ownerId: buyerId,
      accountKind: "USER_AM_HELD",
      currency: "AM",
      amount: -holdAm,
    }),
  );
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

function expectFeeCredit(referenceId: string, buyerId: string, creditAm = FEE_CREDIT): void {
  const credits = transactionsForReference(referenceId, "FEE_CREDIT");
  expect(credits, `one FEE_CREDIT for ${referenceId}`).toHaveLength(1);
  const credit = credits[0];
  if (credit === undefined) {
    throw new Error("expected a FEE_CREDIT transaction");
  }
  expect(credit.referenceType).toBe("OFFER");
  expect(credit.referenceId).toBe(referenceId);
  const lines = ledgerLinesForTransaction(harness.client, credit.id);
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual(
    expect.objectContaining({
      ownerType: "PLATFORM",
      ownerId: "PLATFORM",
      accountKind: "PLATFORM_AM_REVENUE",
      currency: "AM",
      amount: -creditAm,
    }),
  );
  expect(lines).toContainEqual(
    expect.objectContaining({
      ownerType: "USER",
      ownerId: buyerId,
      accountKind: "USER_AM_AVAILABLE",
      currency: "AM",
      amount: creditAm,
    }),
  );
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
}

function expectNoFeeCredit(referenceId: string): void {
  expect(transactionsForReference(referenceId, "FEE_CREDIT")).toHaveLength(0);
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
    expect(Number(row.total), `transaction ${row.id} must sum to zero`).toBe(0);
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
    expect(
      Number(row.total),
      `${row.owner_id} ${row.kind} must not be negative`,
    ).toBeGreaterThanOrEqual(0);
  }
}

function allNotifications(): NotificationRow[] {
  return harness.client.db.select().from(notifications).orderBy(sql`rowid asc`).all();
}

function emailOf(userId: string): string {
  return readUser(userId).email;
}

function notificationSnapshot(): NotificationSnapshot {
  return {
    notificationIds: new Set(allNotifications().map((row) => row.id)),
    outboxIds: new Set(getOutbox(harness.client).map((row) => row.id)),
  };
}

/**
 * Assert the exact notification delta of suspend/unsuspend/sweep: exactly the
 * expected new notifications (recipient + type + link) and exactly one mirrored
 * outbox row per new notification. An empty list asserts zero new rows.
 */
function expectNewNotifications(
  before: NotificationSnapshot,
  expected: readonly ExpectedNotification[],
): NotificationRow[] {
  const fresh = allNotifications().filter((row) => !before.notificationIds.has(row.id));
  expect(
    fresh.map((row) => `${row.userId}:${row.type}`).sort(),
    "new notifications must match the expected recipients and types exactly",
  ).toEqual(expected.map((item) => `${item.userId}:${item.type}`).sort());

  for (const item of expected) {
    const matches = fresh.filter((row) => row.userId === item.userId && row.type === item.type);
    expect(matches, `exactly one ${item.type} for ${item.userId}`).toHaveLength(1);
    const row = matches[0];
    if (row === undefined) {
      throw new Error(`expected one ${item.type} notification for ${item.userId}`);
    }
    expect(row.title.trim().length).toBeGreaterThan(0);
    expect(row.body.trim().length).toBeGreaterThan(0);
    if (item.link !== undefined) {
      expect(row.link, `${item.type} link`).toBe(item.link);
    }
    expect(row.readAt).toBeNull();
  }

  const freshOutbox = getOutbox(harness.client).filter((row) => !before.outboxIds.has(row.id));
  expect(
    freshOutbox,
    "every new notification must add exactly one mirrored outbox row",
  ).toHaveLength(fresh.length);
  for (const row of fresh) {
    const mirrors = freshOutbox.filter(
      (outbox) =>
        outbox.toEmail === emailOf(row.userId) &&
        outbox.subject === row.title &&
        outbox.body === row.body &&
        outbox.tokenLink === null,
    );
    expect(mirrors, `one mirrored outbox row for ${row.type}`).toHaveLength(1);
  }
  return fresh;
}

function sessionsFor(userId: string): number {
  return harness.client.db.select().from(sessions).where(eq(sessions.userId, userId)).all().length;
}

function auditRowsForAction(action: string): Array<typeof auditLog.$inferSelect> {
  return harness.client.db.select().from(auditLog).where(eq(auditLog.action, action)).all();
}

function expectNoSecrets(value: unknown, secrets: readonly (string | null | undefined)[]): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of [
    "password_hash",
    "passwordHash",
    "document_path",
    "documentPath",
    "token_hash",
    "tokenHash",
  ]) {
    expect(serialized).not.toContain(forbidden);
  }
  for (const secret of secrets) {
    if (secret !== null && secret !== undefined && secret !== "") {
      expect(serialized).not.toContain(secret);
    }
  }
}

async function expectSuspendedMeRejected(session: AuthSessionCookies): Promise<void> {
  await expectError(
    await request(harness.app, "/api/v1/me", { cookies: session.cookies }),
    401,
    "UNAUTHENTICATED",
  );
}

// ---------------------------------------------------------------------------
// List fixture
// ---------------------------------------------------------------------------

type ListFixture = {
  adminSession: AuthSessionCookies;
  admin: UserRow;
  alice: UserRow;
  bob: UserRow;
  carol: UserRow;
  dave: UserRow;
  eve: UserRow;
  descIds: string[];
};

function buildListFixture(): ListFixture {
  const base = harness.clock.now();
  const { admin, session: adminSession } = makeAdmin({
    id: "user-admin-list",
    name: "Admin Liste",
    createdAt: base - 60_000,
    updatedAt: base - 60_000,
  });
  const alice = createUser(harness.client, {
    id: "user-alice",
    name: "Alice Martin",
    email: "alice.martin@example.com",
    status: "ACTIVE",
    kycStatus: "APPROVED",
    emailVerifiedAt: base - 39_000,
    createdAt: base - 40_000,
    updatedAt: base - 40_000,
  });
  const bob = createUser(harness.client, {
    id: "user-bob",
    name: "Bob Dupont",
    email: "bob.dupont@example.com",
    status: "ACTIVE",
    kycStatus: "PENDING",
    emailVerifiedAt: base - 29_000,
    createdAt: base - 30_000,
    updatedAt: base - 30_000,
  });
  const carol = createUser(harness.client, {
    id: "user-carol",
    name: "Carol Petit",
    email: "carol.petit@example.com",
    status: "SUSPENDED",
    kycStatus: "REJECTED",
    emailVerifiedAt: null,
    createdAt: base - 20_000,
    updatedAt: base - 20_000,
  });
  const dave = createUser(harness.client, {
    id: "user-dave",
    name: "Dave Martin",
    email: "dave.martin@example.com",
    status: "SUSPENDED",
    kycStatus: "APPROVED",
    emailVerifiedAt: base - 9_000,
    createdAt: base - 10_000,
    updatedAt: base - 10_000,
  });
  const eve = createUser(harness.client, {
    id: "user-eve",
    name: "Eve Durand",
    email: "eve.durand@example.com",
    status: "ACTIVE",
    kycStatus: "NOT_SUBMITTED",
    emailVerifiedAt: null,
    createdAt: base - 5_000,
    updatedAt: base - 5_000,
  });

  return {
    adminSession,
    admin,
    alice,
    bob,
    carol,
    dave,
    eve,
    descIds: [eve.id, dave.id, carol.id, bob.id, alice.id, admin.id],
  };
}

function idsOf(body: UserListBody): string[] {
  return body.data.map((item) => item.id);
}

describe("GET /api/v1/admin/users list", () => {
  it("returns defaults (page 1, limit 20), the exact summary shape, newest-first order, and no secrets", async () => {
    const fx = buildListFixture();

    const body = await listUsers(fx.adminSession);

    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(6);
    expect(idsOf(body)).toEqual(fx.descIds);
    for (const item of body.data) {
      expect(item).toEqual(expectedSummary(readUser(item.id)));
    }
    expect(body.data.find((item) => item.id === fx.carol.id)).toMatchObject({
      status: "suspended",
      kyc_status: "rejected",
      email_verified: false,
      role: "user",
    });
    expect(body.data.find((item) => item.id === fx.admin.id)).toMatchObject({
      role: "admin",
      status: "active",
    });
    expectNoSecrets(body, ["test-password-hash"]);
  });

  it("filters q case-insensitively over name OR email and returns an empty page when nothing matches", async () => {
    const fx = buildListFixture();

    const byNameUpper = await listUsers(fx.adminSession, "?q=ALICE");
    expect(idsOf(byNameUpper)).toEqual([fx.alice.id]);
    expect(byNameUpper.total).toBe(1);

    const byNameSubstring = await listUsers(fx.adminSession, "?q=martin");
    expect(idsOf(byNameSubstring)).toEqual([fx.dave.id, fx.alice.id]);
    expect(byNameSubstring.total).toBe(2);

    const byEmailUpper = await listUsers(fx.adminSession, "?q=DUPONT@EXAMPLE");
    expect(idsOf(byEmailUpper)).toEqual([fx.bob.id]);
    expect(byEmailUpper.total).toBe(1);

    const byDomain = await listUsers(fx.adminSession, "?q=example.com");
    expect(byDomain.total).toBe(6);
    expect(idsOf(byDomain)).toEqual(fx.descIds);

    const none = await listUsers(fx.adminSession, "?q=zzz-none-absent");
    expect(none).toEqual({ data: [], page: 1, limit: 20, total: 0 });
  });

  it("filters by status and kyc_status exactly, including combinations with q", async () => {
    const fx = buildListFixture();

    const active = await listUsers(fx.adminSession, "?status=active");
    expect(idsOf(active)).toEqual([fx.eve.id, fx.bob.id, fx.alice.id, fx.admin.id]);
    expect(active.total).toBe(4);

    const suspended = await listUsers(fx.adminSession, "?status=suspended");
    expect(idsOf(suspended)).toEqual([fx.dave.id, fx.carol.id]);
    expect(suspended.total).toBe(2);

    const approved = await listUsers(fx.adminSession, "?kyc_status=approved");
    expect(idsOf(approved)).toEqual([fx.dave.id, fx.alice.id]);

    const pending = await listUsers(fx.adminSession, "?kyc_status=pending");
    expect(idsOf(pending)).toEqual([fx.bob.id]);

    const rejected = await listUsers(fx.adminSession, "?kyc_status=rejected");
    expect(idsOf(rejected)).toEqual([fx.carol.id]);

    const notSubmitted = await listUsers(fx.adminSession, "?kyc_status=not_submitted");
    expect(idsOf(notSubmitted)).toEqual([fx.eve.id, fx.admin.id]);

    const comboStatusKyc = await listUsers(
      fx.adminSession,
      "?status=suspended&kyc_status=approved",
    );
    expect(idsOf(comboStatusKyc)).toEqual([fx.dave.id]);

    const comboQStatus = await listUsers(fx.adminSession, "?q=martin&status=active");
    expect(idsOf(comboQStatus)).toEqual([fx.alice.id]);

    const comboQKyc = await listUsers(fx.adminSession, "?q=martin&kyc_status=approved");
    expect(idsOf(comboQKyc)).toEqual([fx.dave.id, fx.alice.id]);
    expect(comboQKyc.total).toBe(2);
  });

  it("rejects invalid status and kyc_status filter values with 422 VALIDATION_ERROR", async () => {
    const fx = buildListFixture();

    for (const query of [
      "?status=ACTIVE",
      "?status=Suspended",
      "?status=banned",
      "?status=",
      "?kyc_status=Approved",
      "?kyc_status=APPROVED",
      "?kyc_status=verified",
      "?kyc_status=",
    ]) {
      await expectError(await listUsersRaw(fx.adminSession, query), 422, "VALIDATION_ERROR");
    }
  });

  it("paginates exactly with echoed page/limit/total, allows limit 50, and returns an empty page beyond the end", async () => {
    const fx = buildListFixture();

    const page1 = await listUsers(fx.adminSession, "?page=1&limit=2");
    expect(page1).toMatchObject({ page: 1, limit: 2, total: 6 });
    expect(idsOf(page1)).toEqual(fx.descIds.slice(0, 2));

    const page2 = await listUsers(fx.adminSession, "?page=2&limit=2");
    expect(page2).toMatchObject({ page: 2, limit: 2, total: 6 });
    expect(idsOf(page2)).toEqual(fx.descIds.slice(2, 4));

    const page3 = await listUsers(fx.adminSession, "?page=3&limit=2");
    expect(idsOf(page3)).toEqual(fx.descIds.slice(4, 6));

    const beyond = await listUsers(fx.adminSession, "?page=4&limit=2");
    expect(beyond).toEqual({ data: [], page: 4, limit: 2, total: 6 });

    const maximum = await listUsers(fx.adminSession, "?limit=50");
    expect(maximum.limit).toBe(50);
    expect(idsOf(maximum)).toEqual(fx.descIds);

    for (const query of [
      "?page=0",
      "?page=-1",
      "?page=1.5",
      "?page=x",
      "?limit=0",
      "?limit=51",
      "?limit=-1",
      "?limit=abc",
    ]) {
      await expectError(await listUsersRaw(fx.adminSession, query), 422, "VALIDATION_ERROR");
    }
  });

  it("breaks created_at ties by ascending id", async () => {
    const base = harness.clock.now();
    const { session: adminSession } = makeAdmin({
      id: "user-admin-tie",
      createdAt: base - 100_000,
      updatedAt: base - 100_000,
    });
    // Created in reverse id order on purpose: asc id must still win over rowid.
    createUser(harness.client, {
      id: "user-tie-b",
      email: "tie-b@example.com",
      createdAt: base - 10_000,
      updatedAt: base - 10_000,
    });
    createUser(harness.client, {
      id: "user-tie-a",
      email: "tie-a@example.com",
      createdAt: base - 10_000,
      updatedAt: base - 10_000,
    });

    const body = await listUsers(adminSession, "?limit=50");

    expect(idsOf(body)).toEqual(["user-tie-a", "user-tie-b", "user-admin-tie"]);
  });
});

// ---------------------------------------------------------------------------
// Detail fixture
// ---------------------------------------------------------------------------

const DETAIL_PASSWORD_HASH = "scrypt$sentinel-detail-password-hash";

type DetailFixture = {
  admin: UserRow;
  adminSession: AuthSessionCookies;
  target: UserRow;
  targetSession: AuthSessionCookies;
  base: number;
  rejectedSubmissionId: string;
  approvedSubmissionId: string;
  documentPaths: string[];
  activeListing: ListingRow;
  pausedListing: ListingRow;
  soldListing: ListingRow;
  removedListing: ListingRow;
  expiredListing: ListingRow;
  orderSellerListing: ListingRow;
  buyerPendingOffer: OfferRow;
  buyerParentOffer: OfferRow;
  counterForTarget: OfferRow;
  sellerPendingOffer: OfferRow;
  sellerParentOffer: OfferRow;
  counterByTarget: OfferRow;
  sellerOrder: OrderRow;
  buyerOrder: OrderRow;
  shipAuditId: string;
  insertedMatchingIdsDesc: string[];
  unrelatedAuditIds: string[];
};

async function buildDetailFixture(): Promise<DetailFixture> {
  const base = harness.clock.now();
  const { admin, session: adminSession } = makeAdmin({ email: "detail-admin@example.com" });

  const target = createUser(harness.client, {
    email: "detail.user@example.com",
    name: "Détail Utilisatrice",
    passwordHash: DETAIL_PASSWORD_HASH,
    status: "ACTIVE",
    kycStatus: "NOT_SUBMITTED",
    emailVerifiedAt: base,
    createdAt: base - 100_000,
    updatedAt: base - 90_000,
  });
  const targetSession = sessionFor(target);
  const otherSeller = createKycUser(harness.client, { email: "detail-other-seller@example.com" });
  const otherBuyer = createKycUser(harness.client, { email: "detail-other-buyer@example.com" });
  const otherBuyer2 = createKycUser(harness.client, { email: "detail-other-buyer2@example.com" });

  // Real KYC lifecycle: submit -> reject -> resubmit -> approve.
  const rejectedSubmissionId = await submitKycViaApi(targetSession, "CIN-DETAIL-1");
  harness.advanceClockMs(1_000);
  await reviewKycViaApi(
    adminSession,
    rejectedSubmissionId,
    "reject",
    "Document illisible, photo floue",
  );
  harness.advanceClockMs(1_000);
  const approvedSubmissionId = await submitKycViaApi(targetSession, "CIN-DETAIL-2");
  harness.advanceClockMs(1_000);
  await reviewKycViaApi(adminSession, approvedSubmissionId, "approve");

  const documentPaths = harness.client.db
    .select()
    .from(kycSubmissions)
    .where(eq(kycSubmissions.userId, target.id))
    .all()
    .map((row) => row.documentPath);
  expect(documentPaths).toHaveLength(2);

  // Wallet precondition through the real ledger service.
  postWelcomeBonus(harness.client, target.id, 300_000);
  postBuyAmSetup(harness.client, target.id, 120_000);
  postOfferHold(harness.client, target.id, 5_000);

  // Listings in several statuses (factory preconditions, as in the read suites).
  const orderSellerListing = addListing(target, {
    title: "Annonce commande vendeur détail",
    createdAt: base - 60_000,
    askAm: 15_000,
    minOfferAm: 10_000,
    shippingAm: 1_000,
    initialAskAm: 15_000,
  });
  const activeListing = addListing(target, {
    title: "Annonce active détail",
    createdAt: base - 50_000,
  });
  createListingImage(harness.client, { listing: activeListing });
  const pausedListing = addListing(target, {
    title: "Annonce en pause détail",
    createdAt: base - 40_000,
    status: "PAUSED",
  });
  const soldListing = addListing(target, {
    title: "Annonce vendue détail",
    createdAt: base - 30_000,
    status: "SOLD",
  });
  const removedListing = addListing(target, {
    title: "Annonce retirée détail",
    createdAt: base - 20_000,
    status: "REMOVED",
  });
  const expiredListing = addListing(target, {
    title: "Annonce expirée détail",
    createdAt: base - 10_000,
    status: "EXPIRED",
    expiresAt: base - 5_000,
  });

  const foreignListing1 = addListing(otherSeller, { title: "Annonce autre vendeur une" });
  const foreignListing2 = addListing(otherSeller, { title: "Annonce autre vendeur deux" });
  const otherOrderListing = addListing(otherSeller, {
    title: "Annonce commande acheteur détail",
    createdAt: base - 48_000,
    askAm: 20_000,
    minOfferAm: 10_000,
    shippingAm: 3_000,
    initialAskAm: 20_000,
  });

  // Offers where the target is buyer (plain + countered pair) ...
  const buyerPendingOffer = createOffer(harness.client, {
    listing: foreignListing1,
    buyer: target,
    amount: 40_000,
    createdAt: base - 45_000,
    now: base,
  });
  const buyerParentOffer = createOffer(harness.client, {
    listing: foreignListing2,
    buyer: target,
    amount: 40_000,
    createdAt: base - 35_000,
    now: base,
  });
  const counterForTarget = createOffer(harness.client, {
    listing: foreignListing2,
    parentOffer: buyerParentOffer,
    amount: 45_000,
    feeAm: 0,
    createdAt: base - 34_000,
    now: base - 34_000,
  });

  // ... and where the target is seller (plain + countered pair created by target).
  const sellerPendingOffer = createOffer(harness.client, {
    listing: activeListing,
    buyer: otherBuyer,
    amount: 41_000,
    createdAt: base - 25_000,
    now: base,
  });
  const sellerParentOffer = createOffer(harness.client, {
    listing: activeListing,
    buyer: otherBuyer2,
    amount: 39_000,
    createdAt: base - 15_000,
    now: base,
  });
  const counterByTarget = createOffer(harness.client, {
    listing: activeListing,
    parentOffer: sellerParentOffer,
    amount: 44_000,
    feeAm: 0,
    createdAt: base - 14_000,
    now: base - 14_000,
  });

  // Orders where the target is seller (then shipped by the target through the
  // real API, which writes the ORDER_SHIPPED audit with the target as actor)
  // and where the target is buyer (FUNDED, feeding wallet am_escrow).
  const sellerOrder = createOrder(harness.client, {
    listing: orderSellerListing,
    buyer: otherBuyer,
    status: "FUNDED",
    now: base,
    createdAt: base - 55_000,
    shipByAt: base + 3 * DAY_MS,
  });
  const buyerOrder = createOrder(harness.client, {
    listing: otherOrderListing,
    buyer: target,
    status: "FUNDED",
    now: base,
    createdAt: base - 48_000,
    shipByAt: base + 3 * DAY_MS,
  });
  await shipViaApi(sessionFor(target), sellerOrder.id);
  const shipAudit = harness.client.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "ORDER_SHIPPED"))
    .all()
    .find((row) => row.actorId === target.id && row.entityId === sellerOrder.id);
  if (shipAudit === undefined) {
    throw new Error("expected the real ORDER_SHIPPED audit row");
  }

  // Audit precondition rows for the read aggregation (direct inserts, the same
  // precondition pattern as the notifications pagination fixtures): 23 matching
  // rows with distinct timestamps below `base`, plus 3 unrelated rows newer
  // than everything that must be excluded. Matching total is therefore
  // 23 inserted + 1 real ship audit = 24.
  const insertedMatchingIdsDesc: string[] = [];
  for (let index = 22; index >= 0; index -= 1) {
    insertedMatchingIdsDesc.push(`audit-detail-${String(index).padStart(2, "0")}`);
  }
  for (let index = 0; index < 23; index += 1) {
    const isEntityRow = index === 7;
    harness.client.db
      .insert(auditLog)
      .values({
        id: `audit-detail-${String(index).padStart(2, "0")}`,
        actorId: isEntityRow ? admin.id : target.id,
        action: `TEST_AUDIT_${index}`,
        entityType: isEntityRow ? "USER" : "ORDER",
        entityId: isEntityRow ? target.id : sellerOrder.id,
        metadataJson:
          index % 3 === 0
            ? null
            : index % 3 === 1
              ? JSON.stringify({ reason: `motif-${index}` })
              : JSON.stringify({ rating: 5 }),
        ip: "203.0.113.10",
        createdAt: base - 90_000 + index * 1_000,
      })
      .run();
  }
  const unrelatedAuditIds: string[] = [];
  const unrelatedRows: Array<{
    id: string;
    actorId: string | null;
    entityType: string;
    entityId: string;
  }> = [
    {
      id: "audit-unrelated-actor",
      actorId: otherBuyer.id,
      entityType: "ORDER",
      entityId: sellerOrder.id,
    },
    {
      id: "audit-unrelated-entity",
      actorId: admin.id,
      entityType: "USER",
      entityId: otherBuyer.id,
    },
    { id: "audit-unrelated-null", actorId: null, entityType: "ORDER", entityId: buyerOrder.id },
  ];
  unrelatedRows.forEach((row, index) => {
    unrelatedAuditIds.push(row.id);
    harness.client.db
      .insert(auditLog)
      .values({
        ...row,
        action: `TEST_UNRELATED_${index}`,
        metadataJson: JSON.stringify({ reason: "exclu" }),
        ip: "203.0.113.11",
        createdAt: base + 60_000 + index * 1_000,
      })
      .run();
  });

  return {
    admin,
    adminSession,
    target,
    targetSession,
    base,
    rejectedSubmissionId,
    approvedSubmissionId,
    documentPaths,
    activeListing,
    pausedListing,
    soldListing,
    removedListing,
    expiredListing,
    orderSellerListing,
    buyerPendingOffer,
    buyerParentOffer,
    counterForTarget,
    sellerPendingOffer,
    sellerParentOffer,
    counterByTarget,
    sellerOrder,
    buyerOrder,
    shipAuditId: shipAudit.id,
    insertedMatchingIdsDesc,
    unrelatedAuditIds,
  };
}

describe("GET /api/v1/admin/users/:id detail", () => {
  it("returns every component with the pinned shapes, matching the source endpoints, and no secrets", async () => {
    const fx = await buildDetailFixture();

    const detail = await getDetail(fx.adminSession, fx.target.id);

    // User summary.
    expect(detail.user).toEqual(expectedSummary(readUser(fx.target.id)));
    expect(detail.user).toMatchObject({
      email: "detail.user@example.com",
      role: "user",
      status: "active",
      email_verified: true,
      kyc_status: "approved",
    });

    // KYC history: newest first, exact admin-kyc item shape, deep-equal to the
    // corresponding GET /admin/kyc items.
    expect(detail.kyc_history.map((item) => item.id)).toEqual([
      fx.approvedSubmissionId,
      fx.rejectedSubmissionId,
    ]);
    for (const item of detail.kyc_history) {
      expect(Object.keys(item).sort()).toEqual(KYC_ITEM_KEYS);
      expect(item.user_id).toBe(fx.target.id);
      expect(item.document_mime).toBe("image/jpeg");
    }
    expect(detail.kyc_history.map((item) => item.status)).toEqual(["APPROVED", "REJECTED"]);
    expect(detail.kyc_history.map((item) => item.submitted_at)).toEqual([fx.base + 2_000, fx.base]);
    const adminKycResponse = await request(harness.app, "/api/v1/admin/kyc?limit=50", {
      cookies: fx.adminSession.cookies,
    });
    expect(adminKycResponse.status).toBe(200);
    const adminKycBody = (await adminKycResponse.json()) as { data: KycItem[] };
    const adminKycById = new Map(adminKycBody.data.map((item) => [item.id, item]));
    for (const item of detail.kyc_history) {
      expect(item).toEqual(adminKycById.get(item.id));
    }

    // Listings: newest first, all statuses, public summary shape.
    expect(detail.listings.map((item) => item.id)).toEqual([
      fx.expiredListing.id,
      fx.removedListing.id,
      fx.soldListing.id,
      fx.pausedListing.id,
      fx.activeListing.id,
      fx.orderSellerListing.id,
    ]);
    for (const item of detail.listings) {
      expect(Object.keys(item).sort()).toEqual(LISTING_SUMMARY_KEYS);
      expect(Object.keys(item.category).sort()).toEqual(["id", "name_fr", "slug"]);
      expect(Object.keys(item.seller).sort()).toEqual(["id", "name"]);
      expect(item.seller_id).toBe(fx.target.id);
      expect(item.seller).toEqual({ id: fx.target.id, name: fx.target.name });
    }
    const statusByListing = new Map(detail.listings.map((item) => [item.id, item.status]));
    expect(statusByListing.get(fx.activeListing.id)).toBe("ACTIVE");
    expect(statusByListing.get(fx.pausedListing.id)).toBe("PAUSED");
    expect(statusByListing.get(fx.soldListing.id)).toBe("SOLD");
    expect(statusByListing.get(fx.removedListing.id)).toBe("REMOVED");
    expect(statusByListing.get(fx.expiredListing.id)).toBe("EXPIRED");
    // The factory order creation marks its listing SOLD.
    expect(statusByListing.get(fx.orderSellerListing.id)).toBe("SOLD");
    const activeItem = detail.listings.find((item) => item.id === fx.activeListing.id);
    if (activeItem === undefined) {
      throw new Error("expected the ACTIVE listing in the detail");
    }
    expect(activeItem.image).not.toBeNull();
    if (activeItem.image !== null) {
      expect(Object.keys(activeItem.image).sort()).toEqual([
        "id",
        "mime",
        "size_bytes",
        "sort_order",
        "url",
      ]);
    }
    const publicResponse = await request(harness.app, "/api/v1/listings?limit=50");
    expect(publicResponse.status).toBe(200);
    const publicBody = (await publicResponse.json()) as { data: ListingSummaryDto[] };
    expect(activeItem).toEqual(publicBody.data.find((item) => item.id === fx.activeListing.id));

    // Offers: buyer-side and seller-side rows including both counter pairs,
    // newest first, exact GET /offers list shape, deep-equal to admin list items.
    expect(detail.offers.map((item) => item.id)).toEqual([
      fx.counterByTarget.id,
      fx.sellerParentOffer.id,
      fx.sellerPendingOffer.id,
      fx.counterForTarget.id,
      fx.buyerParentOffer.id,
      fx.buyerPendingOffer.id,
    ]);
    for (const item of detail.offers) {
      expect(Object.keys(item).sort()).toEqual(OFFER_LIST_KEYS);
      expect(item.hold_am).toBe(item.amount_am + item.shipping_am);
    }
    const offerById = new Map(detail.offers.map((item) => [item.id, item]));
    expect(offerById.get(fx.buyerParentOffer.id)).toMatchObject({
      kind: "buyer_offer",
      status: "countered",
      counter_offer_id: fx.counterForTarget.id,
    });
    expect(offerById.get(fx.counterForTarget.id)).toMatchObject({
      kind: "seller_counter",
      status: "pending",
      counter_offer_id: null,
    });
    expect(offerById.get(fx.sellerParentOffer.id)).toMatchObject({
      status: "countered",
      counter_offer_id: fx.counterByTarget.id,
    });
    const adminOffersResponse = await request(harness.app, "/api/v1/offers?role=admin&limit=50", {
      cookies: fx.adminSession.cookies,
    });
    expect(adminOffersResponse.status).toBe(200);
    const adminOffersBody = (await adminOffersResponse.json()) as { data: OfferListItem[] };
    const adminOfferById = new Map(adminOffersBody.data.map((item) => [item.id, item]));
    for (const item of detail.offers) {
      expect(item).toEqual(adminOfferById.get(item.id));
    }

    // Orders: buyer-side FUNDED and seller-side SHIPPED, newest first.
    expect(detail.orders.map((item) => item.id)).toEqual([fx.buyerOrder.id, fx.sellerOrder.id]);
    for (const item of detail.orders) {
      expect(Object.keys(item).sort()).toEqual(ORDER_LIST_ITEM_KEYS);
      expect(item.total_am).toBe(item.item_price_am + item.shipping_am);
    }
    expect(detail.orders.map((item) => item.status)).toEqual(["funded", "shipped"]);
    expect(detail.orders.map((item) => item.buyer_id)).toEqual([
      fx.target.id,
      fx.sellerOrder.buyerId,
    ]);
    const adminOrdersResponse = await request(harness.app, "/api/v1/admin/orders?limit=50", {
      cookies: fx.adminSession.cookies,
    });
    expect(adminOrdersResponse.status).toBe(200);
    const adminOrdersBody = (await adminOrdersResponse.json()) as { data: OrderListItem[] };
    const adminOrderById = new Map(adminOrdersBody.data.map((item) => [item.id, item]));
    for (const item of detail.orders) {
      expect(item).toEqual(adminOrderById.get(item.id));
    }

    // Wallet: exactly the four pinned fields, equal to GET /wallet for the user
    // and to the independently computed ledger/order totals.
    expect(Object.keys(detail.wallet).sort()).toEqual(WALLET_KEYS);
    expect(detail.wallet).toEqual({
      mad_available: 180_000,
      am_available: 114_900,
      am_held: 5_000,
      am_escrow: 23_000,
    });
    const walletResponse = await request(harness.app, "/api/v1/wallet", {
      cookies: fx.targetSession.cookies,
    });
    expect(walletResponse.status).toBe(200);
    const walletBody = (await walletResponse.json()) as { data: WalletDetail };
    expect(detail.wallet).toEqual({
      mad_available: walletBody.data.mad_available,
      am_available: walletBody.data.am_available,
      am_held: walletBody.data.am_held,
      am_escrow: walletBody.data.am_escrow,
    });

    // Audit summary: matching rows only (actor = target, plus the USER-entity
    // row by the admin, plus the real ship audit), newest first.
    expect(Object.keys(detail.audit).sort()).toEqual(["recent", "total"]);
    expect(detail.audit.total).toBe(24);
    expect(detail.audit.recent).toHaveLength(20);
    expect(detail.audit.recent[0]?.id).toBe(fx.shipAuditId);
    expect(detail.audit.recent[0]).toMatchObject({
      action: "ORDER_SHIPPED",
      entity_type: "ORDER",
      entity_id: fx.sellerOrder.id,
      actor_id: fx.target.id,
      metadata: null,
    });
    for (const item of detail.audit.recent) {
      const keys = Object.keys(item).sort();
      expect(AUDIT_REQUIRED_KEYS.every((required) => keys.includes(required))).toBe(true);
      expect(keys.every((keyName) => AUDIT_ALLOWED_KEYS.includes(keyName))).toBe(true);
      expect(
        item.metadata === null ||
          (typeof item.metadata === "object" && !Array.isArray(item.metadata)),
      ).toBe(true);
    }
    const auditTimestamps = detail.audit.recent.map((item) => item.created_at);
    expect(auditTimestamps).toEqual([...auditTimestamps].sort((a, b) => b - a));

    // Deep no-secrets scan over the whole response.
    const targetSessionRow = harness.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, fx.target.id))
      .all()
      .find((row) => row.id !== undefined);
    expectNoSecrets(detail, [
      DETAIL_PASSWORD_HASH,
      fx.targetSession.sessionToken,
      fx.targetSession.csrfToken,
      fx.adminSession.sessionToken,
      targetSessionRow?.tokenHash,
      ...fx.documentPaths,
    ]);
  });

  it("caps audit recent at 20 newest-first rows, excludes unrelated rows, and parses metadata", async () => {
    const fx = await buildDetailFixture();

    const detail = await getDetail(fx.adminSession, fx.target.id);

    expect(detail.audit.total).toBe(24);
    expect(detail.audit.recent).toHaveLength(20);
    expect(detail.audit.recent.map((item) => item.id)).toEqual([
      fx.shipAuditId,
      ...fx.insertedMatchingIdsDesc.slice(0, 19),
    ]);
    for (const unrelatedId of fx.unrelatedAuditIds) {
      expect(detail.audit.recent.map((item) => item.id)).not.toContain(unrelatedId);
    }
    const byId = new Map(detail.audit.recent.map((item) => [item.id, item]));
    // In-window metadata parsing equivalents: index 21 (21 % 3 === 0) has null
    // metadata; index 4 (4 % 3 === 1) has a reason object; index 7 is the
    // admin-actor USER-entity row with a reason object. (Indexes 0 and 1 carry
    // the same patterns but fall outside the recent window asserted above.)
    expect(byId.get("audit-detail-21")?.metadata).toBeNull();
    expect(byId.get("audit-detail-04")?.metadata).toEqual({ reason: "motif-4" });
    expect(byId.get("audit-detail-07")).toMatchObject({
      actor_id: fx.admin.id,
      entity_type: "USER",
      entity_id: fx.target.id,
      metadata: { reason: "motif-7" },
    });
    // The four oldest matching inserted rows (indexes 0..3) fall off the
    // 20-row recent window; index 4 is the oldest row still inside it.
    expect(byId.has("audit-detail-03")).toBe(false);
    expect(byId.has("audit-detail-04")).toBe(true);
  });

  it("returns 404 NOT_FOUND for an unknown user id", async () => {
    const { session: adminSession } = makeAdmin();

    await expectError(await getDetailRaw(adminSession, randomUUID()), 404, "NOT_FOUND");
    await expectError(await getDetailRaw(adminSession, "user_missing"), 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// Suspension fixtures (real offer/counter/order flows through the API)
// ---------------------------------------------------------------------------

type SellerSuspensionFixture = {
  admin: UserRow;
  adminSession: AuthSessionCookies;
  seller: UserRow;
  sellerSession: AuthSessionCookies;
  buyer1: UserRow;
  buyer2: UserRow;
  activeListing: ListingRow;
  secondActiveListing: ListingRow;
  pausedListing: ListingRow;
  soldListing: ListingRow;
  removedListing: ListingRow;
  offer1: OfferRow;
  parent2: OfferRow;
  counter2: OfferRow;
};

async function buildSellerSuspensionFixture(): Promise<SellerSuspensionFixture> {
  const { admin, session: adminSession } = makeAdmin({ email: "suspend-seller-admin@example.com" });
  const seller = createKycUser(harness.client, { email: "suspend-seller@example.com" });
  const sellerSession = sessionFor(seller);
  const buyer1 = createKycUser(harness.client, { email: "suspend-seller-buyer1@example.com" });
  const buyer2 = createKycUser(harness.client, { email: "suspend-seller-buyer2@example.com" });
  fundAm(buyer1, 200_000);
  fundAm(buyer2, 200_000);

  const activeListing = addListing(seller, { title: "Annonce vendeur suspendu" });
  const secondActiveListing = addListing(seller, { title: "Seconde annonce du vendeur" });
  const pausedListing = addListing(seller, {
    title: "Annonce en pause du vendeur",
    status: "PAUSED",
  });
  const soldListing = addListing(seller, { title: "Annonce vendue du vendeur", status: "SOLD" });
  const removedListing = addListing(seller, {
    title: "Annonce retirée du vendeur",
    status: "REMOVED",
  });

  const offer1 = await createOfferViaApi(sessionFor(buyer1), activeListing.id, OFFER_AMOUNT);
  const parent2 = await createOfferViaApi(sessionFor(buyer2), activeListing.id, 41_000);
  const counter2 = await counterViaApi(sellerSession, parent2.id, COUNTER_AMOUNT);

  return {
    admin,
    adminSession,
    seller,
    sellerSession,
    buyer1,
    buyer2,
    activeListing,
    secondActiveListing,
    pausedListing,
    soldListing,
    removedListing,
    offer1,
    parent2,
    counter2,
  };
}

type BuyerSuspensionFixture = {
  adminSession: AuthSessionCookies;
  target: UserRow;
  targetSession: AuthSessionCookies;
  otherSeller: UserRow;
  otherSellerSession: AuthSessionCookies;
  ownListing: ListingRow;
  ownOffer: OfferRow;
  counterParent: OfferRow;
  counter: OfferRow;
  fundedOrder: OrderRow;
  disputedOrder: OrderRow;
  dispute: typeof disputes.$inferSelect;
};

async function buildBuyerSuspensionFixture(): Promise<BuyerSuspensionFixture> {
  const { session: adminSession } = makeAdmin({ email: "suspend-buyer-admin@example.com" });
  const target = createKycUser(harness.client, { email: "suspend-buyer-target@example.com" });
  const targetSession = sessionFor(target);
  fundAm(target, 250_000);
  const otherSeller = createKycUser(harness.client, { email: "suspend-buyer-seller@example.com" });
  const otherSellerSession = sessionFor(otherSeller);

  const ownListing = addListing(otherSeller, { title: "Annonce offre propre de l'acheteur" });
  const ownOffer = await createOfferViaApi(targetSession, ownListing.id, OFFER_AMOUNT);

  const counterListing = addListing(otherSeller, { title: "Annonce contre-offre acheteur" });
  const counterParent = await createOfferViaApi(targetSession, counterListing.id, OFFER_AMOUNT);
  const counter = await counterViaApi(otherSellerSession, counterParent.id, COUNTER_AMOUNT);

  const fundedListing = addListing(otherSeller, {
    title: "Annonce commande financée acheteur",
    askAm: 30_000,
    minOfferAm: 15_000,
    shippingAm: 2_000,
    initialAskAm: 30_000,
  });
  const fundedOrder = await buyNowViaApi(targetSession, fundedListing.id);

  const disputedListing = addListing(otherSeller, {
    title: "Annonce commande litige acheteur",
    askAm: 20_000,
    minOfferAm: 10_000,
    shippingAm: 1_000,
    initialAskAm: 20_000,
  });
  const disputedOrder = await buyNowViaApi(targetSession, disputedListing.id);
  await shipViaApi(otherSellerSession, disputedOrder.id);
  await confirmViaApi(targetSession, disputedOrder.id);
  const dispute = await disputeViaApi(targetSession, disputedOrder.id);

  return {
    adminSession,
    target,
    targetSession,
    otherSeller,
    otherSellerSession,
    ownListing,
    ownOffer,
    counterParent,
    counter,
    fundedOrder,
    disputedOrder,
    dispute,
  };
}

describe("POST /api/v1/admin/users/:id/suspend (seller side)", () => {
  it("suspends a seller: revokes sessions, pauses ACTIVE listings, cancels pending offers/counters with full release + 1 AM each, audits, and notifies buyers", async () => {
    const fx = await buildSellerSuspensionFixture();
    const now = harness.clock.now();

    const buyer1Before = balances(fx.buyer1.id);
    const buyer2Before = balances(fx.buyer2.id);
    const sellerBefore = balances(fx.seller.id);
    const revenueBefore = platformBalance(PLATFORM_AM_REVENUE);
    const escrowBefore = platformBalance(PLATFORM_AM_ESCROW);
    const ledgerBefore = countRows(harness.client, "ledger_transactions");
    const before = notificationSnapshot();
    const hold1 = fx.offer1.amountAm + fx.offer1.shippingAm;
    const parent2Row = readOffer(fx.parent2.id);
    const hold2 = parent2Row.amountAm + parent2Row.shippingAm;
    expect(readOffer(fx.offer1.id).status).toBe("PENDING");
    expect(readOffer(fx.counter2.id).status).toBe("PENDING");
    expect(parent2Row.status).toBe("COUNTERED");

    const response = await postSuspend(fx.adminSession, fx.seller.id, {
      body: { reason: "  Activité frauduleuse avérée  " },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as SuspendBody;
    expect(Object.keys(body)).toEqual(["data"]);
    expect(Object.keys(body.data)).toEqual(["user"]);
    expectSummaryShape(body.data.user);
    expect(body.data.user).toEqual(expectedSummary(readUser(fx.seller.id)));
    expect(body.data.user).toMatchObject({
      id: fx.seller.id,
      status: "suspended",
      updated_at: now,
    });
    expectNoSecrets(body, [DETAIL_PASSWORD_HASH, fx.sellerSession.sessionToken]);

    // User + sessions.
    expect(readUser(fx.seller.id)).toMatchObject({ status: "SUSPENDED", updatedAt: now });
    expect(sessionsFor(fx.seller.id)).toBe(0);
    await expectSuspendedMeRejected(fx.sellerSession);

    // Listings: only ACTIVE -> PAUSED.
    expect(readListing(fx.activeListing.id).status).toBe("PAUSED");
    expect(readListing(fx.secondActiveListing.id).status).toBe("PAUSED");
    expect(readListing(fx.pausedListing.id).status).toBe("PAUSED");
    expect(readListing(fx.soldListing.id).status).toBe("SOLD");
    expect(readListing(fx.removedListing.id).status).toBe("REMOVED");

    // Offers: pending buyer offer and pending counter cancelled, parent terminal.
    expect(readOffer(fx.offer1.id).status).toBe("CANCELLED");
    expect(readOffer(fx.counter2.id).status).toBe("CANCELLED");
    expect(readOffer(fx.parent2.id).status).toBe("COUNTERED");

    // Money: exact mirror of listing-removal cancellations.
    expectHoldRelease(fx.offer1.id, fx.buyer1.id, hold1);
    expectFeeCredit(fx.offer1.id, fx.buyer1.id, FEE_CREDIT);
    expectHoldRelease(fx.counter2.id, fx.buyer2.id, hold2);
    expectFeeCredit(fx.counter2.id, fx.buyer2.id, FEE_CREDIT);
    expect(balances(fx.buyer1.id).amAvailable).toBe(buyer1Before.amAvailable + hold1 + FEE_CREDIT);
    expect(balances(fx.buyer1.id).amHeld).toBe(buyer1Before.amHeld - hold1);
    expect(balances(fx.buyer2.id).amAvailable).toBe(buyer2Before.amAvailable + hold2 + FEE_CREDIT);
    expect(balances(fx.buyer2.id).amHeld).toBe(buyer2Before.amHeld - hold2);
    expect(platformBalance(PLATFORM_AM_REVENUE)).toBe(revenueBefore - 2 * FEE_CREDIT);
    expect(platformBalance(PLATFORM_AM_ESCROW)).toBe(escrowBefore);
    expect(balances(fx.seller.id)).toEqual(sellerBefore);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerBefore + 4);
    expectLedgerBalanced();
    expectNoNegativeUserBalances();

    // Audit: exactly one USER_SUSPENDED row with the trimmed reason.
    const suspendAudits = auditRowsForAction("USER_SUSPENDED").filter(
      (row) => row.entityId === fx.seller.id,
    );
    expect(suspendAudits).toHaveLength(1);
    expect(suspendAudits[0]).toMatchObject({
      actorId: fx.admin.id,
      entityType: "USER",
      entityId: fx.seller.id,
      createdAt: now,
    });
    expect(JSON.parse(suspendAudits[0]?.metadataJson ?? "null")).toEqual({
      reason: "Activité frauduleuse avérée",
    });

    // Notifications: exactly the two buyers, OFFER_REJECTED, mirrored outbox;
    // no LISTING_PAUSED (or anything else) to the suspended seller.
    expectNewNotifications(before, [
      { userId: fx.buyer1.id, type: "OFFER_REJECTED", link: `/offres/${fx.offer1.id}` },
      { userId: fx.buyer2.id, type: "OFFER_REJECTED", link: `/offres/${fx.counter2.id}` },
    ]);
  });

  it("replays an idempotent suspend without duplicate audits, cancellations, notifications, or money movement", async () => {
    const fx = await buildSellerSuspensionFixture();
    const idempotencyKey = key();
    const payload = { reason: "Fraude répétée constatée" };

    const first = await postSuspend(fx.adminSession, fx.seller.id, {
      body: payload,
      key: idempotencyKey,
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as SuspendBody;

    const snapshot = {
      seller: readUser(fx.seller.id),
      buyer1: balances(fx.buyer1.id),
      buyer2: balances(fx.buyer2.id),
      revenue: platformBalance(PLATFORM_AM_REVENUE),
      ledgerTransactions: countRows(harness.client, "ledger_transactions"),
      ledgerEntries: countRows(harness.client, "ledger_entries"),
      auditLog: countRows(harness.client, "audit_log"),
      notifications: countRows(harness.client, "notifications"),
      outbox: countRows(harness.client, "email_outbox"),
      suspendAudits: auditRowsForAction("USER_SUSPENDED").length,
      listing: readListing(fx.activeListing.id),
      offer1: readOffer(fx.offer1.id),
      counter2: readOffer(fx.counter2.id),
      parent2: readOffer(fx.parent2.id),
    };

    const replay = await postSuspend(fx.adminSession, fx.seller.id, {
      body: payload,
      key: idempotencyKey,
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()) as SuspendBody).toEqual(firstBody);

    expect(readUser(fx.seller.id)).toEqual(snapshot.seller);
    expect(balances(fx.buyer1.id)).toEqual(snapshot.buyer1);
    expect(balances(fx.buyer2.id)).toEqual(snapshot.buyer2);
    expect(platformBalance(PLATFORM_AM_REVENUE)).toBe(snapshot.revenue);
    expect(countRows(harness.client, "ledger_transactions")).toBe(snapshot.ledgerTransactions);
    expect(countRows(harness.client, "ledger_entries")).toBe(snapshot.ledgerEntries);
    expect(countRows(harness.client, "audit_log")).toBe(snapshot.auditLog);
    expect(countRows(harness.client, "notifications")).toBe(snapshot.notifications);
    expect(countRows(harness.client, "email_outbox")).toBe(snapshot.outbox);
    expect(auditRowsForAction("USER_SUSPENDED")).toHaveLength(snapshot.suspendAudits);
    expect(readListing(fx.activeListing.id)).toEqual(snapshot.listing);
    expect(readOffer(fx.offer1.id)).toEqual(snapshot.offer1);
    expect(readOffer(fx.counter2.id)).toEqual(snapshot.counter2);
    expect(readOffer(fx.parent2.id)).toEqual(snapshot.parent2);
    expect(transactionsForReference(fx.offer1.id, "FEE_CREDIT")).toHaveLength(1);
    expect(transactionsForReference(fx.counter2.id, "FEE_CREDIT")).toHaveLength(1);
  });
});

describe("POST /api/v1/admin/users/:id/suspend (buyer side)", () => {
  it("cancels the buyer's own pending offers at 0% credit, leaves counters awaiting the buyer, funded orders, and open disputes untouched, then the counter expires at 50%", async () => {
    const fx = await buildBuyerSuspensionFixture();

    const fundedBefore = readOrder(fx.fundedOrder.id);
    const disputedBefore = readOrder(fx.disputedOrder.id);
    const disputeBefore = harness.client.db
      .select()
      .from(disputes)
      .where(eq(disputes.id, fx.dispute.id))
      .get();
    const targetBefore = balances(fx.target.id);
    const revenueBefore = platformBalance(PLATFORM_AM_REVENUE);
    const escrowBefore = platformBalance(PLATFORM_AM_ESCROW);
    const before = notificationSnapshot();
    const ownHold = fx.ownOffer.amountAm + fx.ownOffer.shippingAm;
    const counterParentRow = readOffer(fx.counterParent.id);
    const counterHold = counterParentRow.amountAm + counterParentRow.shippingAm;
    expect(readOffer(fx.ownOffer.id).status).toBe("PENDING");
    expect(readOffer(fx.counter.id).status).toBe("PENDING");
    expect(counterParentRow.status).toBe("COUNTERED");
    expect(fundedBefore.status).toBe("FUNDED");
    expect(disputedBefore.status).toBe("DISPUTED");
    expect(disputeBefore?.status).toBe("OPEN");

    const response = await postSuspend(fx.adminSession, fx.target.id, {
      body: { reason: "Multi-comptes détectés" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as SuspendBody;
    expect(body.data.user).toMatchObject({ id: fx.target.id, status: "suspended" });

    // Sessions revoked.
    expect(readUser(fx.target.id).status).toBe("SUSPENDED");
    expect(sessionsFor(fx.target.id)).toBe(0);
    await expectSuspendedMeRejected(fx.targetSession);

    // Own pending buyer offer: cancelled, full hold released, 0 credit.
    expect(readOffer(fx.ownOffer.id).status).toBe("CANCELLED");
    expectHoldRelease(fx.ownOffer.id, fx.target.id, ownHold);
    expectNoFeeCredit(fx.ownOffer.id);
    expect(balances(fx.target.id).amAvailable).toBe(targetBefore.amAvailable + ownHold);
    expect(balances(fx.target.id).amHeld).toBe(targetBefore.amHeld - ownHold);
    expect(platformBalance(PLATFORM_AM_REVENUE)).toBe(revenueBefore);
    expect(platformBalance(PLATFORM_AM_ESCROW)).toBe(escrowBefore);

    // The other seller's listing is not paused (the seller was not suspended).
    expect(readListing(fx.ownListing.id).status).toBe("ACTIVE");

    // Counter awaiting the target as buyer: untouched, still PENDING, no
    // ledger row against the counter, parent still COUNTERED.
    expect(readOffer(fx.counter.id).status).toBe("PENDING");
    expect(readOffer(fx.counterParent.id).status).toBe("COUNTERED");
    expect(transactionsForReference(fx.counter.id)).toHaveLength(0);

    // Funded order and open dispute untouched, escrow intact.
    expect(readOrder(fx.fundedOrder.id)).toEqual(fundedBefore);
    expect(readOrder(fx.disputedOrder.id)).toEqual(disputedBefore);
    expect(
      harness.client.db.select().from(disputes).where(eq(disputes.id, fx.dispute.id)).get(),
    ).toEqual(disputeBefore);

    // Notifications: only the suspended buyer gets OFFER_REJECTED for their own
    // cancelled offer; the seller gets nothing.
    expectNewNotifications(before, [
      { userId: fx.target.id, type: "OFFER_REJECTED", link: `/offres/${fx.ownOffer.id}` },
    ]);

    // The untouched counter expires normally via the sweep at 50% credit.
    const afterSuspend = balances(fx.target.id);
    const revenueAfterSuspend = platformBalance(PLATFORM_AM_REVENUE);
    const beforeSweep = notificationSnapshot();
    harness.setRealNow(fx.counter.expiresAt);
    await triggerSweep();

    expect(readOffer(fx.counter.id).status).toBe("EXPIRED");
    expect(readOffer(fx.counterParent.id).status).toBe("COUNTERED");
    expectHoldRelease(fx.counter.id, fx.target.id, counterHold);
    expectFeeCredit(fx.counter.id, fx.target.id, FEE_CREDIT);
    expect(balances(fx.target.id).amAvailable).toBe(
      afterSuspend.amAvailable + counterHold + FEE_CREDIT,
    );
    expect(balances(fx.target.id).amHeld).toBe(afterSuspend.amHeld - counterHold);
    expect(platformBalance(PLATFORM_AM_REVENUE)).toBe(revenueAfterSuspend - FEE_CREDIT);
    expect(platformBalance(PLATFORM_AM_ESCROW)).toBe(escrowBefore);
    expectNewNotifications(beforeSweep, [
      { userId: fx.target.id, type: "OFFER_EXPIRED", link: `/offres/${fx.counter.id}` },
    ]);
    expect(readOrder(fx.fundedOrder.id)).toEqual(fundedBefore);
    expect(readOrder(fx.disputedOrder.id)).toEqual(disputedBefore);
    expectLedgerBalanced();
    expectNoNegativeUserBalances();
  });
});

// ---------------------------------------------------------------------------
// Suspend / unsuspend guards
// ---------------------------------------------------------------------------

type GuardFixture = {
  admin: UserRow;
  adminSession: AuthSessionCookies;
  seller: UserRow;
  sellerSession: AuthSessionCookies;
  buyer: UserRow;
  listing: ListingRow;
  offer: OfferRow;
};

async function buildGuardFixture(): Promise<GuardFixture> {
  const { admin, session: adminSession } = makeAdmin({ email: "guards-admin@example.com" });
  const seller = createKycUser(harness.client, { email: "guards-seller@example.com" });
  const sellerSession = sessionFor(seller);
  const buyer = createKycUser(harness.client, { email: "guards-buyer@example.com" });
  fundAm(buyer, 200_000);
  const listing = addListing(seller, { title: "Annonce des gardes suspension" });
  const offer = await createOfferViaApi(sessionFor(buyer), listing.id, OFFER_AMOUNT);
  return { admin, adminSession, seller, sellerSession, buyer, listing, offer };
}

function guardSnapshot(fx: GuardFixture): Record<string, unknown> {
  return {
    seller: readUser(fx.seller.id),
    sellerSessions: sessionsFor(fx.seller.id),
    listing: readListing(fx.listing.id),
    offer: readOffer(fx.offer.id),
    sellerBalances: balances(fx.seller.id),
    buyerBalances: balances(fx.buyer.id),
    revenue: platformBalance(PLATFORM_AM_REVENUE),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    auditLog: countRows(harness.client, "audit_log"),
    notifications: countRows(harness.client, "notifications"),
    outbox: countRows(harness.client, "email_outbox"),
    suspendAudits: auditRowsForAction("USER_SUSPENDED").length,
  };
}

describe("admin users suspend/unsuspend guards", () => {
  it("rejects self-suspension with 403 FORBIDDEN and no state change", async () => {
    const fx = await buildGuardFixture();
    const adminBefore = readUser(fx.admin.id);
    const auditBefore = countRows(harness.client, "audit_log");

    await expectError(
      await postSuspend(fx.adminSession, fx.admin.id, { body: { reason: "Auto-suspension" } }),
      403,
      "FORBIDDEN",
    );

    expect(readUser(fx.admin.id)).toEqual(adminBefore);
    expect(readUser(fx.admin.id).status).toBe("ACTIVE");
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
    expect(auditRowsForAction("USER_SUSPENDED")).toHaveLength(0);
    const me = await request(harness.app, "/api/v1/me", { cookies: fx.adminSession.cookies });
    expect(me.status).toBe(200);
  });

  it("rejects suspending an already suspended user with 409 CONFLICT and no new audit row", async () => {
    const { session: adminSession } = makeAdmin({ email: "guards-twice-admin@example.com" });
    const target = createSuspendedUser(harness.client, {
      email: "guards-already-suspended@example.com",
    });
    const auditBefore = countRows(harness.client, "audit_log");

    await expectError(
      await postSuspend(adminSession, target.id, { body: { reason: "Encore une fois" } }),
      409,
      "CONFLICT",
    );

    expect(readUser(target.id).status).toBe("SUSPENDED");
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
    expect(auditRowsForAction("USER_SUSPENDED")).toHaveLength(0);
  });

  it("returns 404 for unknown suspend and unsuspend targets", async () => {
    const { session: adminSession } = makeAdmin({ email: "guards-unknown-admin@example.com" });

    await expectError(
      await postSuspend(adminSession, randomUUID(), { body: { reason: "Cible absente" } }),
      404,
      "NOT_FOUND",
    );
    await expectError(await postUnsuspend(adminSession, randomUUID()), 404, "NOT_FOUND");
  });

  it("rejects blank, missing, non-string, and over-long reasons with 422 and changes nothing (rollback sanity)", async () => {
    const fx = await buildGuardFixture();
    const before = guardSnapshot(fx);

    const invalidBodies: unknown[] = [
      { reason: "" },
      { reason: "   " },
      {},
      { reason: 123 },
      { reason: null },
      { reason: "x".repeat(201) },
    ];
    for (const body of invalidBodies) {
      await expectError(
        await postSuspend(fx.adminSession, fx.seller.id, { body }),
        422,
        "VALIDATION_ERROR",
      );
      expect(guardSnapshot(fx)).toEqual(before);
    }
    expect(readUser(fx.seller.id).status).toBe("ACTIVE");
    expect(readOffer(fx.offer.id).status).toBe("PENDING");
  });

  it("rejects a missing or malformed Idempotency-Key with 422 and changes nothing", async () => {
    const fx = await buildGuardFixture();
    const before = guardSnapshot(fx);

    for (const badKey of [null, "not-a-uuid", ""]) {
      await expectError(
        await postSuspend(fx.adminSession, fx.seller.id, {
          body: { reason: "Clé manquante" },
          key: badKey,
        }),
        422,
        "VALIDATION_ERROR",
      );
      expect(guardSnapshot(fx)).toEqual(before);
    }
  });

  it("accepts a reason of exactly 200 trimmed characters and records the trimmed value in the audit metadata", async () => {
    const { admin, session: adminSession } = makeAdmin({
      email: "guards-boundary-admin@example.com",
    });
    const target = createKycUser(harness.client, { email: "guards-boundary-target@example.com" });
    const reason = "y".repeat(200);

    const response = await postSuspend(adminSession, target.id, {
      body: { reason: `  ${reason}  ` },
    });
    expect(response.status).toBe(200);

    const audits = auditRowsForAction("USER_SUSPENDED").filter((row) => row.entityId === target.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actorId).toBe(admin.id);
    expect(JSON.parse(audits[0]?.metadataJson ?? "null")).toEqual({ reason });
  });

  it("unsuspends a suspended seller without resuming listings, reopening offers, or restoring sessions, and audits with null metadata", async () => {
    const fx = await buildSellerSuspensionFixture();
    const now = harness.clock.now();

    const suspended = await postSuspend(fx.adminSession, fx.seller.id, {
      body: { reason: "Suspension avant réactivation" },
    });
    expect(suspended.status).toBe(200);
    const buyer1AfterSuspend = balances(fx.buyer1.id);
    const ledgerAfterSuspend = countRows(harness.client, "ledger_transactions");
    const beforeUnsuspend = notificationSnapshot();

    const response = await postUnsuspend(fx.adminSession, fx.seller.id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as SuspendBody;
    expect(Object.keys(body.data)).toEqual(["user"]);
    expectSummaryShape(body.data.user);
    expect(body.data.user).toEqual(expectedSummary(readUser(fx.seller.id)));
    expect(body.data.user).toMatchObject({ id: fx.seller.id, status: "active", updated_at: now });
    expect(readUser(fx.seller.id)).toMatchObject({ status: "ACTIVE", updatedAt: now });

    // Nothing is resumed, reopened, or restored.
    expect(readListing(fx.activeListing.id).status).toBe("PAUSED");
    expect(readListing(fx.secondActiveListing.id).status).toBe("PAUSED");
    expect(readOffer(fx.offer1.id).status).toBe("CANCELLED");
    expect(readOffer(fx.counter2.id).status).toBe("CANCELLED");
    expect(readOffer(fx.parent2.id).status).toBe("COUNTERED");
    expect(sessionsFor(fx.seller.id)).toBe(0);
    await expectSuspendedMeRejected(fx.sellerSession);
    expect(balances(fx.buyer1.id)).toEqual(buyer1AfterSuspend);
    expect(countRows(harness.client, "ledger_transactions")).toBe(ledgerAfterSuspend);
    expectNewNotifications(beforeUnsuspend, []);

    const audits = auditRowsForAction("USER_UNSUSPENDED").filter(
      (row) => row.entityId === fx.seller.id,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorId: fx.admin.id,
      entityType: "USER",
      entityId: fx.seller.id,
      createdAt: now,
    });
    expect(audits[0]?.metadataJson).toBeNull();
  });

  it("rejects unsuspending an ACTIVE user with 409 CONFLICT and no audit row", async () => {
    const { session: adminSession } = makeAdmin({
      email: "guards-unsuspend-active-admin@example.com",
    });
    const target = createUser(harness.client, { email: "guards-unsuspend-active@example.com" });
    const auditBefore = countRows(harness.client, "audit_log");

    await expectError(await postUnsuspend(adminSession, target.id), 409, "CONFLICT");

    expect(readUser(target.id).status).toBe("ACTIVE");
    expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
    expect(auditRowsForAction("USER_UNSUSPENDED")).toHaveLength(0);
  });

  it("rejects unsuspend with a missing or malformed Idempotency-Key with 422 and changes nothing", async () => {
    const { session: adminSession } = makeAdmin({
      email: "guards-unsuspend-key-admin@example.com",
    });
    const target = createSuspendedUser(harness.client, {
      email: "guards-unsuspend-key@example.com",
    });
    const auditBefore = countRows(harness.client, "audit_log");

    for (const badKey of [null, "not-a-uuid"]) {
      await expectError(
        await postUnsuspend(adminSession, target.id, { key: badKey }),
        422,
        "VALIDATION_ERROR",
      );
      expect(readUser(target.id).status).toBe("SUSPENDED");
      expect(countRows(harness.client, "audit_log")).toBe(auditBefore);
    }
    expect(auditRowsForAction("USER_UNSUSPENDED")).toHaveLength(0);
  });
});
