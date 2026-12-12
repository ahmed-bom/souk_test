import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  kycSubmissions,
  listings,
  notifications,
  offers,
  orders,
  users,
} from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  cookieHeader,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  createUser,
  fetchCsrf,
  getOutbox,
  HOUR_MS,
  type ListingRow,
  type OfferRow,
  type OrderRow,
  request,
  requireSetCookie,
  SESSION_COOKIE,
  type TestHttpApp,
  tokenFromLink,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M7-01 notifications and outbox contract (manager-pinned, PLAN.md §5.8, §8.1;
// docs/API.md §1, §10):
// - GET /api/v1/notifications is Auth-only. Query page (default 1), limit
//   (default 20, max 50), unread=true|false; invalid values -> 422
//   VALIDATION_ERROR like the offers/orders lists. Response 200
//   { data, page, limit, total } with only the caller's rows, newest first.
//   Notification objects are exactly { id, user_id, type, title, body, link,
//   read_at, created_at } with type from the schema check constraint.
// - POST /api/v1/notifications/:id/read is Auth + CSRF, owner-only, 200
//   { data: { notification } }; read_at is set to now only when null and a
//   repeat read is idempotent. Unknown id -> 404 NOT_FOUND, another user's
//   notification -> 403 FORBIDDEN, anonymous -> 401. No Idempotency-Key.
// - POST /api/v1/notifications/read-all is Auth + CSRF, 200
//   { data: { updated } } counting only previously-unread rows changed.
// - Every event in the manager mapping creates exactly the pinned
//   notification(s) for exactly the pinned recipient(s) with the pinned
//   link, non-empty French title/body, plus exactly one mirrored
//   email_outbox row per notification (to_email = recipient, subject =
//   title, body = body, token_link = null). Token issuance (verification
//   and password-reset request emails) creates no in-app notification and
//   no extra outbox row. Failing actions and idempotent replays create
//   nothing. Sweeps are proven by advancing the injected clock and making
//   a request, and running a sweep twice duplicates nothing.
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// sessions/CSRF/rate limiting, and the injected clock. No domain, service,
// or database mock. Factory rows are used only as preconditions (listings,
// funding) and for the pagination mechanics, as the existing tests do.

const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;
const OFFER_AMOUNT = 40_000;
const COUNTER_AMOUNT = 45_000;

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const NOTIFICATION_KEYS = [
  "body",
  "created_at",
  "id",
  "link",
  "read_at",
  "title",
  "type",
  "user_id",
].sort();

const NOTIFICATION_TYPES = new Set([
  "EMAIL_VERIFICATION",
  "PASSWORD_RESET",
  "KYC_SUBMITTED",
  "KYC_APPROVED",
  "KYC_REJECTED",
  "WALLET_TOPUP",
  "AM_PURCHASE",
  "AM_REDEMPTION",
  "LISTING_PUBLISHED",
  "LISTING_PAUSED",
  "LISTING_RESUMED",
  "LISTING_REMOVED",
  "LISTING_EXPIRED",
  "LISTING_SOLD",
  "OFFER_RECEIVED",
  "OFFER_ACCEPTED",
  "OFFER_REJECTED",
  "OFFER_COUNTERED",
  "OFFER_WITHDRAWN",
  "OFFER_EXPIRED",
  "ORDER_FUNDED",
  "ORDER_SHIPPED",
  "ORDER_DELIVERED",
  "ORDER_COMPLETED",
  "ORDER_CANCELLED",
  "ORDER_DISPUTED",
  "DISPUTE_RESOLVED",
  "REVIEW_RECEIVED",
]);

const AUTO_CANCEL_LINK = /^\/offres\/[^/]+$/;

type NotificationDto = {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  read_at: number | null;
  created_at: number;
};

type NotificationListBody = {
  data: NotificationDto[];
  page: number;
  limit: number;
  total: number;
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type NotificationRow = typeof notifications.$inferSelect;

type ExpectedNotification = {
  userId: string;
  type: string;
  link?: string | null;
  linkPattern?: RegExp;
  bodyContains?: string;
};

type Snapshot = {
  notificationIds: Set<string>;
  outboxIds: Set<string>;
};

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;
let admin: UserRow;
let stranger: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  seller = createKycUser(harness.client, { email: "notif-seller@example.com" });
  buyer = createKycUser(harness.client, { email: "notif-buyer@example.com" });
  admin = createAdmin(harness.client, { email: "notif-admin@example.com" });
  stranger = createKycUser(harness.client, { email: "notif-stranger@example.com" });
  fundAm(seller, 100_000);
  fundAm(buyer, 1_000_000);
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

function fundAm(user: UserRow, availableAm: number): void {
  if (!Number.isSafeInteger(availableAm) || availableAm <= 0) {
    throw new RangeError("availableAm must be a positive safe integer");
  }
  postWelcomeBonus(harness.client, user.id, availableAm + 100);
  postBuyAmSetup(harness.client, user.id, availableAm + 100);
}

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    category: "cat_electronique",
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

function emailOf(userId: string): string {
  const row = harness.client.db.select().from(users).where(eq(users.id, userId)).get();
  if (row === undefined) {
    throw new Error(`expected user ${userId} to exist`);
  }
  return row.email;
}

function allNotifications(): NotificationRow[] {
  return harness.client.db.select().from(notifications).orderBy(sql`rowid asc`).all();
}

function notificationsFor(userId: string): NotificationRow[] {
  return allNotifications().filter((row) => row.userId === userId);
}

function snapshot(): Snapshot {
  return {
    notificationIds: new Set(allNotifications().map((row) => row.id)),
    outboxIds: new Set(getOutbox(harness.client).map((row) => row.id)),
  };
}

/**
 * Assert the exact delta of one action: exactly the expected new
 * notifications (recipient + type + pinned link, non-empty title/body) and
 * exactly one mirrored outbox row per new notification. An empty expected
 * list asserts zero new notifications and zero new outbox rows.
 */
function expectNewNotifications(
  before: Snapshot,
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
    expect(row.title).toMatch(/[A-Za-zÀ-ÿ]/);
    expect(row.body).toMatch(/[A-Za-zÀ-ÿ]/);
    if (item.link !== undefined) {
      expect(row.link, `${item.type} link`).toBe(item.link);
    }
    if (item.linkPattern !== undefined) {
      expect(
        row.link === null || item.linkPattern.test(row.link),
        `${item.type} link ${row.link} must be null or match ${item.linkPattern}`,
      ).toBe(true);
    }
    if (item.bodyContains !== undefined) {
      expect(row.body).toContain(item.bodyContains);
    }
    expect(row.readAt).toBeNull();
    expect(Number.isSafeInteger(row.createdAt)).toBe(true);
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
    expect(
      mirrors,
      `one mirrored outbox row for ${row.type} to ${emailOf(row.userId)}`,
    ).toHaveLength(1);
  }
  return fresh;
}

function expectNotificationShape(dto: NotificationDto): void {
  expect(Object.keys(dto).sort()).toEqual(NOTIFICATION_KEYS);
  expect(dto.id).toEqual(expect.any(String));
  expect(dto.id.length).toBeGreaterThan(0);
  expect(dto.user_id).toEqual(expect.any(String));
  expect(NOTIFICATION_TYPES.has(dto.type), `unknown notification type ${dto.type}`).toBe(true);
  expect(dto.title.trim().length).toBeGreaterThan(0);
  expect(dto.body.trim().length).toBeGreaterThan(0);
  expect(dto.link === null || typeof dto.link === "string").toBe(true);
  expect(dto.read_at === null || Number.isSafeInteger(dto.read_at)).toBe(true);
  expect(Number.isSafeInteger(dto.created_at)).toBe(true);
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

/** Advance the fake clock past a deadline and run the request-start sweep. */
async function triggerSweep(): Promise<void> {
  const response = await request(harness.app, "/api/v1/categories");
  expect(response.status).toBe(200);
}

async function anonPost(routePath: string, json: unknown): Promise<Response> {
  const csrf = await fetchCsrf(harness.app);
  return request(harness.app, routePath, {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json,
  });
}

async function sessionFromResponse(
  response: Response,
  userId: string,
): Promise<AuthSessionCookies> {
  const cookie = requireSetCookie(response, SESSION_COOKIE, "session-creating response");
  const csrf = await fetchCsrf(harness.app, { [SESSION_COOKIE]: cookie.value });
  const cookies = {
    [SESSION_COOKIE]: cookie.value,
    [CSRF_COOKIE]: csrf.token,
  };
  return {
    userId,
    sessionToken: cookie.value,
    csrfToken: csrf.token,
    cookies,
    cookie: cookieHeader(cookies),
  };
}

async function registerUser(
  email: string,
  password = "MotDePasse123",
): Promise<{ userId: string; session: AuthSessionCookies }> {
  const csrf = await fetchCsrf(harness.app);
  const response = await request(harness.app, "/api/v1/auth/register", {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: { name: "Karim Haddad", email, password },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { id: string } };
  const session = await sessionFromResponse(response, body.data.id);
  return { userId: body.data.id, session };
}

function latestTokenLink(email: string, fragment: string): string {
  const rows = getOutbox(harness.client).filter(
    (row) => row.toEmail === email && row.tokenLink?.includes(fragment) === true,
  );
  const latest = rows.at(-1);
  if (latest?.tokenLink === undefined || latest.tokenLink === null) {
    throw new Error(`expected a token outbox row for ${email} containing ${fragment}`);
  }
  return latest.tokenLink;
}

/** Assert a token-issuance step: no notification, exactly one token outbox row. */
function expectIssuanceOnly(before: Snapshot, email: string, fragment: string): void {
  const freshNotifications = allNotifications().filter(
    (row) => !before.notificationIds.has(row.id),
  );
  expect(freshNotifications, "issuance must not create an in-app notification").toHaveLength(0);

  const freshOutbox = getOutbox(harness.client).filter((row) => !before.outboxIds.has(row.id));
  expect(freshOutbox, "issuance must create exactly its token outbox row").toHaveLength(1);
  const row = freshOutbox[0];
  if (row === undefined) {
    throw new Error("expected the issuance outbox row");
  }
  expect(row.toEmail).toBe(email);
  expect(row.subject.trim().length).toBeGreaterThan(0);
  expect(row.body.trim().length).toBeGreaterThan(0);
  expect(row.tokenLink).toContain(fragment);
}

function kycForm(options: { idNumber?: string; filename?: string } = {}): FormData {
  const form = new FormData();
  form.set("full_name", "Karim Haddad");
  form.set("id_type", "CIN");
  form.set("id_number", options.idNumber ?? "CIN-123456");
  form.set(
    "document",
    new File([JPEG_BYTES], options.filename ?? "identite.jpg", { type: "image/jpeg" }),
  );
  return form;
}

async function submitKyc(session: AuthSessionCookies, form: FormData): Promise<string> {
  const response = await request(harness.app, "/api/v1/kyc", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    form,
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { id: string } };
  return body.data.id;
}

async function reviewKyc(
  submissionId: string,
  action: "approve" | "reject",
  reason?: string,
): Promise<void> {
  const session = sessionFor(admin);
  const response = await request(harness.app, `/api/v1/admin/kyc/${submissionId}/${action}`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    ...(reason === undefined ? {} : { json: { reason } }),
  });
  expect(response.status).toBe(200);
}

async function postTopup(
  session: AuthSessionCookies,
  amountMad: number,
  idempotencyKey: string = key(),
): Promise<Response> {
  return request(harness.app, "/api/v1/wallet/topup", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": idempotencyKey },
    json: { amount_mad: amountMad },
  });
}

async function topupOk(session: AuthSessionCookies, amountMad = 1_000): Promise<void> {
  const response = await postTopup(session, amountMad);
  expect(response.status).toBe(201);
}

function listingForm(): FormData {
  const form = new FormData();
  form.set("title", "Vélo de ville rénové");
  form.set("description", "Vélo de ville rénové avec panier et freins neufs, prêt à rouler.");
  form.set("category_id", "cat_electronique");
  form.set("condition", "BON_ETAT");
  form.set("city", "Casablanca");
  form.set("ask_am", String(ASK));
  form.set("min_offer_am", String(MIN_OFFER));
  form.set("shipping_am", String(SHIPPING));
  form.set("price_drop_enabled", "true");
  form.set("duration_days", "7");
  form.append("images", new File([JPEG_BYTES], "photo.jpg", { type: "image/jpeg" }));
  return form;
}

async function createListingViaApi(): Promise<string> {
  const session = sessionFor(seller);
  const response = await request(harness.app, "/api/v1/listings", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key() },
    form: listingForm(),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { listing: { id: string } } };
  return body.data.listing.id;
}

async function mutateListing(
  method: "POST" | "DELETE",
  routePath: string,
  session: AuthSessionCookies,
  json?: unknown,
): Promise<Response> {
  return request(harness.app, routePath, {
    method,
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key() },
    ...(json === undefined ? {} : { json }),
  });
}

async function postOfferRaw(
  listingId: string,
  session: AuthSessionCookies,
  amountAm: number,
  idempotencyKey: string = key(),
): Promise<Response> {
  return request(harness.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": idempotencyKey },
    json: { amount_am: amountAm },
  });
}

async function createOfferViaApi(
  listingId: string,
  session: AuthSessionCookies,
  amountAm = OFFER_AMOUNT,
): Promise<OfferRow> {
  const response = await postOfferRaw(listingId, session, amountAm);
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function postOfferAction(
  routePath: string,
  session: AuthSessionCookies,
  json?: unknown,
  idempotencyKey: string = key(),
): Promise<Response> {
  return request(harness.app, routePath, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": idempotencyKey },
    ...(json === undefined ? {} : { json }),
  });
}

async function createCounterViaApi(offerId: string, amountAm = COUNTER_AMOUNT): Promise<OfferRow> {
  const response = await postOfferAction(`/api/v1/offers/${offerId}/counter`, sessionFor(seller), {
    amount_am: amountAm,
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { offer: { id: string } } };
  return readOffer(body.data.offer.id);
}

async function acceptOffer(offerId: string): Promise<string> {
  const response = await postOfferAction(`/api/v1/offers/${offerId}/accept`, sessionFor(seller));
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { order: { id: string } } };
  return body.data.order.id;
}

async function counterAccept(counterId: string): Promise<string> {
  const response = await postOfferAction(
    `/api/v1/offers/${counterId}/counter-accept`,
    sessionFor(buyer),
  );
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { order: { id: string } } };
  return body.data.order.id;
}

async function buyNowRaw(
  listingId: string,
  session: AuthSessionCookies,
  idempotencyKey: string = key(),
): Promise<Response> {
  return request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

async function buyNowOk(listingId: string, session: AuthSessionCookies): Promise<string> {
  const response = await buyNowRaw(listingId, session);
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { order: { id: string } } };
  return body.data.order.id;
}

async function shipOk(orderId: string): Promise<void> {
  const response = await postOfferAction(`/api/v1/orders/${orderId}/ship`, sessionFor(seller), {
    carrier: "Amana",
    tracking_number: `TRK-${orderId}`,
  });
  expect(response.status).toBe(200);
}

async function confirmOk(orderId: string): Promise<void> {
  const response = await postOfferAction(
    `/api/v1/orders/${orderId}/confirm-delivery`,
    sessionFor(buyer),
  );
  expect(response.status).toBe(200);
}

type DeliveredOrder = {
  orderId: string;
  listingId: string;
  shipByAt: number;
  disputeWindowEndsAt: number;
};

async function deliveredOrderViaApi(title: string): Promise<DeliveredOrder> {
  const listing = addListing({ title });
  const fundedAt = harness.clock.now();
  const orderId = await buyNowOk(listing.id, sessionFor(buyer));

  harness.setRealNow(fundedAt + HOUR_MS);
  await shipOk(orderId);

  harness.setRealNow(fundedAt + 2 * HOUR_MS);
  await confirmOk(orderId);

  const row = readOrder(orderId);
  if (row.disputeWindowEndsAt === null) {
    throw new Error("expected dispute_window_ends_at after delivery");
  }
  return {
    orderId,
    listingId: listing.id,
    shipByAt: row.shipByAt,
    disputeWindowEndsAt: row.disputeWindowEndsAt,
  };
}

async function openDisputeViaApi(orderId: string): Promise<string> {
  const response = await postOfferAction(`/api/v1/orders/${orderId}/dispute`, sessionFor(buyer), {
    reason: "DAMAGED",
    description: "Article reçu endommagé et inutilisable.",
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { dispute: { id: string } } };
  return body.data.dispute.id;
}

async function getNotifications(
  session: AuthSessionCookies,
  query = "",
): Promise<NotificationListBody> {
  const response = await request(harness.app, `/api/v1/notifications${query}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as NotificationListBody;
}

describe("GET /api/v1/notifications", () => {
  it("returns an empty first page by default for an authenticated non-KYC user", async () => {
    const fresh = createUser(harness.client, {
      email: "notif-list-empty@example.com",
      emailVerifiedAt: null,
    });

    const response = await request(harness.app, "/api/v1/notifications", {
      cookies: sessionFor(fresh).cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as NotificationListBody;
    expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(body).toEqual({ data: [], page: 1, limit: 20, total: 0 });
  });

  it("returns only the caller's notifications, newest first, with the exact shape", async () => {
    const buyerSession = sessionFor(buyer);
    for (let index = 0; index < 3; index += 1) {
      await topupOk(buyerSession);
      if (index < 2) {
        harness.advanceClockMs(1_000);
      }
    }
    await topupOk(sessionFor(stranger));

    const buyerRows = notificationsFor(buyer.id);
    expect(buyerRows).toHaveLength(3);

    const body = await getNotifications(buyerSession);
    expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(3);
    expect(body.data.map((item) => item.id)).toEqual(buyerRows.map((row) => row.id).reverse());
    for (const item of body.data) {
      expectNotificationShape(item);
      expect(item).toMatchObject({
        user_id: buyer.id,
        type: "WALLET_TOPUP",
        link: "/portefeuille",
        read_at: null,
      });
    }

    const strangerBody = await getNotifications(sessionFor(stranger));
    expect(strangerBody.total).toBe(1);
    expect(strangerBody.data.map((item) => item.user_id)).toEqual([stranger.id]);
    expect(strangerBody.data.map((item) => item.id)).not.toContain(buyerRows[0]?.id);
  });

  it("filters unread=true and unread=false against read_at", async () => {
    const buyerSession = sessionFor(buyer);
    for (let index = 0; index < 3; index += 1) {
      await topupOk(buyerSession);
      if (index < 2) {
        harness.advanceClockMs(1_000);
      }
    }
    const rows = notificationsFor(buyer.id);
    const target = rows.at(-1);
    if (target === undefined) {
      throw new Error("expected a generated notification");
    }

    const readResponse = await request(harness.app, `/api/v1/notifications/${target.id}/read`, {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(readResponse.status).toBe(200);

    const unread = await getNotifications(buyerSession, "?unread=true");
    expect(unread.total).toBe(2);
    expect(unread.data.map((item) => item.id).sort()).toEqual(
      rows
        .filter((row) => row.id !== target.id)
        .map((row) => row.id)
        .sort(),
    );
    for (const item of unread.data) {
      expect(item.read_at).toBeNull();
    }

    const read = await getNotifications(buyerSession, "?unread=false");
    expect(read.total).toBe(1);
    expect(read.data[0]?.id).toBe(target.id);
    expect(read.data[0]?.read_at).not.toBeNull();

    const all = await getNotifications(buyerSession);
    expect(all.total).toBe(3);
  });

  it.each(["unread=yes", "unread=1", "unread=TRUE"])(
    "rejects an invalid unread value (%s) with 422 VALIDATION_ERROR",
    async (query) => {
      const response = await request(harness.app, `/api/v1/notifications?${query}`, {
        cookies: sessionFor(buyer).cookies,
      });
      await expectError(response, 422, "VALIDATION_ERROR");
    },
  );

  it.each([
    "page=0",
    "page=-1",
    "page=abc",
    "page=1.5",
    "limit=0",
    "limit=51",
    "limit=abc",
    "limit=-1",
  ])("rejects invalid pagination (%s) with 422 VALIDATION_ERROR", async (query) => {
    const response = await request(harness.app, `/api/v1/notifications?${query}`, {
      cookies: sessionFor(buyer).cookies,
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });

  it("paginates factory-inserted precondition rows with exact totals and no overlap", async () => {
    const base = harness.clock.now();
    for (let index = 0; index < 25; index += 1) {
      harness.client.db
        .insert(notifications)
        .values({
          id: `factory-notif-${index}`,
          userId: buyer.id,
          type: "WALLET_TOPUP",
          title: `Rechargement ${index}`,
          body: `Votre portefeuille a été rechargé (${index}).`,
          link: "/portefeuille",
          readAt: index % 5 === 0 ? base + index * 1_000 + 1 : null,
          createdAt: base + index * 1_000,
        })
        .run();
    }
    for (let index = 0; index < 3; index += 1) {
      harness.client.db
        .insert(notifications)
        .values({
          id: `factory-other-${index}`,
          userId: stranger.id,
          type: "WALLET_TOPUP",
          title: `Autre ${index}`,
          body: `Notification d'un autre utilisateur (${index}).`,
          link: "/portefeuille",
          readAt: null,
          createdAt: base + index * 1_000,
        })
        .run();
    }

    const session = sessionFor(buyer);
    const page1 = await getNotifications(session, "?page=1&limit=10");
    const page2 = await getNotifications(session, "?page=2&limit=10");
    const page3 = await getNotifications(session, "?page=3&limit=10");
    const page4 = await getNotifications(session, "?page=4&limit=10");

    for (const [page, expectedLength] of [
      [page1, 10],
      [page2, 10],
      [page3, 5],
      [page4, 0],
    ] as const) {
      expect(page.total).toBe(25);
      expect(page.data).toHaveLength(expectedLength);
    }
    expect(page1.page).toBe(1);
    expect(page1.limit).toBe(10);
    expect(page3.page).toBe(3);

    const idsOf = (page: NotificationListBody): string[] => page.data.map((item) => item.id);
    expect(idsOf(page1)).toEqual(
      Array.from({ length: 10 }, (_, index) => `factory-notif-${24 - index}`),
    );
    expect(idsOf(page2)).toEqual(
      Array.from({ length: 10 }, (_, index) => `factory-notif-${14 - index}`),
    );
    expect(idsOf(page3)).toEqual(
      Array.from({ length: 5 }, (_, index) => `factory-notif-${4 - index}`),
    );

    const seen = new Set([...idsOf(page1), ...idsOf(page2), ...idsOf(page3)]);
    expect(seen.size).toBe(25);
    for (const item of page1.data) {
      expectNotificationShape(item);
    }

    const defaults = await getNotifications(session);
    expect(defaults).toMatchObject({ page: 1, limit: 20, total: 25 });
    expect(defaults.data).toHaveLength(20);

    const maxPage = await getNotifications(session, "?limit=50");
    expect(maxPage.limit).toBe(50);
    expect(maxPage.data).toHaveLength(25);
  });
});

describe("POST /api/v1/notifications read endpoints", () => {
  it("marks one notification read at now and keeps read_at unchanged on a repeat read", async () => {
    const buyerSession = sessionFor(buyer);
    await topupOk(buyerSession);
    const row = notificationsFor(buyer.id)[0];
    if (row === undefined) {
      throw new Error("expected the topup notification to exist");
    }
    expect(row.readAt).toBeNull();

    harness.advanceClockMs(5_000);
    const readAt = harness.clock.now();
    const response = await request(harness.app, `/api/v1/notifications/${row.id}/read`, {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { notification: NotificationDto } };
    expect(Object.keys(body)).toEqual(["data"]);
    expect(Object.keys(body.data)).toEqual(["notification"]);
    expectNotificationShape(body.data.notification);
    expect(body.data.notification).toMatchObject({
      id: row.id,
      user_id: buyer.id,
      type: "WALLET_TOPUP",
      link: "/portefeuille",
      read_at: readAt,
    });
    expect(notificationsFor(buyer.id)[0]?.readAt).toBe(readAt);

    harness.advanceClockMs(5_000);
    const replay = await request(harness.app, `/api/v1/notifications/${row.id}/read`, {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { data: { notification: NotificationDto } };
    expect(replayBody.data.notification.read_at).toBe(readAt);
    expect(notificationsFor(buyer.id)[0]?.readAt).toBe(readAt);
  });

  it("read-all updates only previously-unread rows and reports the exact count", async () => {
    const buyerSession = sessionFor(buyer);
    for (let index = 0; index < 3; index += 1) {
      await topupOk(buyerSession);
      harness.advanceClockMs(1_000);
    }
    const rows = notificationsFor(buyer.id);
    expect(rows).toHaveLength(3);
    const oldest = rows[0];
    if (oldest === undefined) {
      throw new Error("expected generated notifications");
    }

    const firstReadAt = harness.clock.now();
    const single = await request(harness.app, `/api/v1/notifications/${oldest.id}/read`, {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(single.status).toBe(200);

    harness.advanceClockMs(1_000);
    const readAllAt = harness.clock.now();
    const response = await request(harness.app, "/api/v1/notifications/read-all", {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { updated: number } };
    expect(Object.keys(body)).toEqual(["data"]);
    expect(body.data).toEqual({ updated: 2 });

    const after = notificationsFor(buyer.id);
    expect(after.map((row) => row.readAt).sort()).toEqual(
      [firstReadAt, readAllAt, readAllAt].sort((a, b) => a - b),
    );
    expect(after.find((row) => row.id === oldest.id)?.readAt).toBe(firstReadAt);

    const again = await request(harness.app, "/api/v1/notifications/read-all", {
      method: "POST",
      cookies: buyerSession.cookies,
      csrf: buyerSession.csrfToken,
    });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { data: { updated: number } }).data).toEqual({ updated: 0 });
    expect(notificationsFor(buyer.id).map((row) => row.readAt)).toEqual(
      after.map((row) => row.readAt),
    );

    const strangerSession = sessionFor(stranger);
    const strangerResponse = await request(harness.app, "/api/v1/notifications/read-all", {
      method: "POST",
      cookies: strangerSession.cookies,
      csrf: strangerSession.csrfToken,
    });
    expect(strangerResponse.status).toBe(200);
    expect(((await strangerResponse.json()) as { data: { updated: number } }).data).toEqual({
      updated: 0,
    });
  });
});

describe("notification events: email tokens and KYC", () => {
  it("creates EMAIL_VERIFICATION only on successful verification, not at issuance", async () => {
    const email = "notif-verify@example.com";
    const beforeRegister = snapshot();
    const { userId } = await registerUser(email);
    expectIssuanceOnly(beforeRegister, email, "/verifier?");

    const token = tokenFromLink(latestTokenLink(email, "/verifier?"));
    const beforeVerify = snapshot();
    const verified = await anonPost("/api/v1/auth/verify-email", { token });
    expect(verified.status).toBe(200);

    expectNewNotifications(beforeVerify, [
      { userId, type: "EMAIL_VERIFICATION", link: "/connexion" },
    ]);
  });

  it("creates PASSWORD_RESET only on successful reset, not at issuance", async () => {
    const email = "notif-reset@example.com";
    const { userId } = await registerUser(email);

    const beforeForgot = snapshot();
    const forgot = await anonPost("/api/v1/auth/forgot-password", { email });
    expect(forgot.status).toBe(202);
    expectIssuanceOnly(beforeForgot, email, "/reinitialiser?");

    const token = tokenFromLink(latestTokenLink(email, "/reinitialiser?"));
    const beforeReset = snapshot();
    const reset = await anonPost("/api/v1/auth/reset-password", {
      token,
      password: "NouveauMot456",
    });
    expect(reset.status).toBe(200);

    expectNewNotifications(beforeReset, [{ userId, type: "PASSWORD_RESET", link: "/connexion" }]);
  });

  it("creates KYC_SUBMITTED for the user on KYC submission", async () => {
    const user = createUser(harness.client, {
      email: "notif-kyc-submitted@example.com",
      emailVerifiedAt: harness.clock.now(),
    });
    const before = snapshot();
    await submitKyc(sessionFor(user), kycForm());
    expectNewNotifications(before, [{ userId: user.id, type: "KYC_SUBMITTED", link: "/kyc" }]);
  });

  it("creates KYC_APPROVED for the user on admin approval and nothing for the admin", async () => {
    const user = createUser(harness.client, {
      email: "notif-kyc-approved@example.com",
      emailVerifiedAt: harness.clock.now(),
    });
    const submissionId = await submitKyc(sessionFor(user), kycForm());

    const before = snapshot();
    await reviewKyc(submissionId, "approve");
    expectNewNotifications(before, [{ userId: user.id, type: "KYC_APPROVED", link: "/kyc" }]);
  });

  it("creates KYC_REJECTED containing the rejection reason on admin rejection", async () => {
    const user = createUser(harness.client, {
      email: "notif-kyc-rejected@example.com",
      emailVerifiedAt: harness.clock.now(),
    });
    const submissionId = await submitKyc(
      sessionFor(user),
      kycForm({ filename: "identite-refusee.jpg" }),
    );
    const submission = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, submissionId))
      .get();
    if (submission === undefined) {
      throw new Error("expected the KYC submission row");
    }
    const reason = "Document illisible, photo floue";

    const before = snapshot();
    await reviewKyc(submissionId, "reject", reason);
    const fresh = expectNewNotifications(before, [
      { userId: user.id, type: "KYC_REJECTED", link: "/kyc", bodyContains: reason },
    ]);
    const row = fresh[0];
    if (row === undefined) {
      throw new Error("expected the KYC_REJECTED notification");
    }
    expect(`${row.title}\n${row.body}\n${row.link ?? ""}`).not.toContain(submission.documentPath);
    expect(`${row.title}\n${row.body}`).not.toContain("identite-refusee.jpg");
  });

  it("creates KYC_SUBMITTED again when a rejected user resubmits", async () => {
    const user = createUser(harness.client, {
      email: "notif-kyc-resubmit@example.com",
      emailVerifiedAt: harness.clock.now(),
    });
    const session = sessionFor(user);
    const firstId = await submitKyc(session, kycForm());
    await reviewKyc(firstId, "reject", "Document illisible");

    const before = snapshot();
    await submitKyc(session, kycForm({ idNumber: "CIN-654321" }));
    expectNewNotifications(before, [{ userId: user.id, type: "KYC_SUBMITTED", link: "/kyc" }]);
  });
});

describe("notification events: wallet", () => {
  it("creates WALLET_TOPUP on POST /wallet/topup", async () => {
    const user = createKycUser(harness.client, { email: "notif-topup@example.com" });
    const before = snapshot();
    const response = await postTopup(sessionFor(user), 10_000);
    expect(response.status).toBe(201);
    expectNewNotifications(before, [
      { userId: user.id, type: "WALLET_TOPUP", link: "/portefeuille" },
    ]);
  });

  it("creates AM_PURCHASE on POST /wallet/buy-am", async () => {
    const user = createKycUser(harness.client, { email: "notif-buy-am@example.com" });
    postWelcomeBonus(harness.client, user.id, 100_000);
    const session = sessionFor(user);
    const before = snapshot();
    const response = await request(harness.app, "/api/v1/wallet/buy-am", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      headers: { "Idempotency-Key": key() },
      json: { amount_mad: 50_000 },
    });
    expect(response.status).toBe(201);
    expectNewNotifications(before, [
      { userId: user.id, type: "AM_PURCHASE", link: "/portefeuille" },
    ]);
  });

  it("creates AM_REDEMPTION on POST /wallet/sell-am", async () => {
    const user = createKycUser(harness.client, { email: "notif-sell-am@example.com" });
    fundAm(user, 50_000);
    const session = sessionFor(user);
    const before = snapshot();
    const response = await request(harness.app, "/api/v1/wallet/sell-am", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      headers: { "Idempotency-Key": key() },
      json: { amount_am: 10_000 },
    });
    expect(response.status).toBe(201);
    expectNewNotifications(before, [
      { userId: user.id, type: "AM_REDEMPTION", link: "/portefeuille" },
    ]);
  });
});

describe("notification events: listings", () => {
  it("creates LISTING_PUBLISHED for the seller on listing creation", async () => {
    const before = snapshot();
    const listingId = await createListingViaApi();
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_PUBLISHED", link: `/annonces/${listingId}` },
    ]);
  });

  it("creates LISTING_PAUSED for the seller on pause", async () => {
    const listing = addListing();
    const before = snapshot();
    const response = await mutateListing(
      "POST",
      `/api/v1/listings/${listing.id}/pause`,
      sessionFor(seller),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_PAUSED", link: "/vendre/annonces" },
    ]);
  });

  it("creates LISTING_RESUMED for the seller on resume", async () => {
    const listing = addListing({ status: "PAUSED" });
    const before = snapshot();
    const response = await mutateListing(
      "POST",
      `/api/v1/listings/${listing.id}/resume`,
      sessionFor(seller),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_RESUMED", link: `/annonces/${listing.id}` },
    ]);
  });

  it("creates LISTING_REMOVED for the seller on seller removal without pending offers", async () => {
    const listing = addListing();
    const before = snapshot();
    const response = await mutateListing(
      "DELETE",
      `/api/v1/listings/${listing.id}`,
      sessionFor(seller),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_REMOVED", link: "/vendre/annonces" },
    ]);
  });

  it("creates LISTING_REMOVED and per-buyer OFFER_REJECTED on seller removal with a pending offer and counter", async () => {
    const otherBuyer = createKycUser(harness.client, {
      email: "notif-remove-other@example.com",
    });
    fundAm(otherBuyer, 90_000);
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));
    await createCounterViaApi(offer.id);
    await createOfferViaApi(listing.id, sessionFor(otherBuyer), 41_000);

    const before = snapshot();
    const response = await mutateListing(
      "DELETE",
      `/api/v1/listings/${listing.id}`,
      sessionFor(seller),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_REMOVED", link: "/vendre/annonces" },
      { userId: buyer.id, type: "OFFER_REJECTED", linkPattern: AUTO_CANCEL_LINK },
      { userId: otherBuyer.id, type: "OFFER_REJECTED", linkPattern: AUTO_CANCEL_LINK },
    ]);
  });

  it("creates LISTING_REMOVED and buyer OFFER_REJECTED on admin removal", async () => {
    const listing = addListing();
    await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    const response = await mutateListing(
      "POST",
      `/api/v1/admin/listings/${listing.id}/remove`,
      sessionFor(admin),
      { reason: "Annonce supprimée pour non-conformité" },
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_REMOVED", link: "/vendre/annonces" },
      { userId: buyer.id, type: "OFFER_REJECTED", linkPattern: AUTO_CANCEL_LINK },
    ]);
  });

  it("creates LISTING_EXPIRED for the seller via the sweep and duplicates nothing on a second sweep", async () => {
    const expiresAt = harness.clock.now() + 2 * HOUR_MS;
    const listing = addListing({ expiresAt });

    const before = snapshot();
    harness.setRealNow(expiresAt);
    await triggerSweep();
    expect(readListing(listing.id).status).toBe("EXPIRED");
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_EXPIRED", link: "/vendre/annonces" },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });
});

describe("notification events: offers and counters", () => {
  it("creates OFFER_RECEIVED only for the seller on offer creation", async () => {
    const listing = addListing();
    const before = snapshot();
    await createOfferViaApi(listing.id, sessionFor(buyer));
    expectNewNotifications(before, [
      { userId: seller.id, type: "OFFER_RECEIVED", link: "/vendre/offres" },
    ]);
  });

  it("creates OFFER_WITHDRAWN only for the seller on buyer withdrawal", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    const response = await postOfferAction(
      `/api/v1/offers/${offer.id}/withdraw`,
      sessionFor(buyer),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "OFFER_WITHDRAWN", link: "/vendre/offres" },
    ]);
  });

  it("creates OFFER_REJECTED only for the buyer on seller rejection", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    const response = await postOfferAction(`/api/v1/offers/${offer.id}/reject`, sessionFor(seller));
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_REJECTED", link: `/offres/${offer.id}` },
    ]);
  });

  it("creates OFFER_COUNTERED only for the buyer linking to the parent offer", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    await createCounterViaApi(offer.id);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_COUNTERED", link: `/offres/${offer.id}` },
    ]);
  });

  it("creates OFFER_REJECTED only for the seller on buyer counter-rejection", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));
    const counter = await createCounterViaApi(offer.id);

    const before = snapshot();
    const response = await postOfferAction(
      `/api/v1/offers/${counter.id}/counter-reject`,
      sessionFor(buyer),
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "OFFER_REJECTED", link: "/vendre/offres" },
    ]);
  });

  it("creates OFFER_EXPIRED for the buyer via the sweep when a pending offer expires, without duplicates", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    harness.setRealNow(offer.expiresAt);
    await triggerSweep();
    expect(readOffer(offer.id).status).toBe("EXPIRED");
    expect(readListing(listing.id).status).toBe("ACTIVE");
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_EXPIRED", link: `/offres/${offer.id}` },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });

  it("creates OFFER_EXPIRED for the buyer via the sweep when a pending counter expires", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));
    const counter = await createCounterViaApi(offer.id);

    const before = snapshot();
    harness.setRealNow(counter.expiresAt);
    await triggerSweep();
    expect(readOffer(counter.id).status).toBe("EXPIRED");
    expect(readOffer(offer.id).status).toBe("COUNTERED");
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_EXPIRED", link: `/offres/${counter.id}` },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });
});

describe("notification events: funded orders", () => {
  it("on offer acceptance notifies the buyer, the seller, and both sides of the funded order", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));

    const before = snapshot();
    const orderId = await acceptOffer(offer.id);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_ACCEPTED", link: `/offres/${offer.id}` },
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
    ]);
  });

  it("on offer acceptance auto-cancels another pending buyer with OFFER_REJECTED", async () => {
    const otherBuyer = createKycUser(harness.client, {
      email: "notif-accept-other@example.com",
    });
    fundAm(otherBuyer, 90_000);
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));
    await createOfferViaApi(listing.id, sessionFor(otherBuyer), 41_000);

    const before = snapshot();
    const orderId = await acceptOffer(offer.id);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "OFFER_ACCEPTED", link: `/offres/${offer.id}` },
      { userId: otherBuyer.id, type: "OFFER_REJECTED", linkPattern: AUTO_CANCEL_LINK },
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
    ]);
  });

  it("on counter acceptance notifies the seller with OFFER_ACCEPTED and both sides of the funded order", async () => {
    const listing = addListing();
    const offer = await createOfferViaApi(listing.id, sessionFor(buyer));
    const counter = await createCounterViaApi(offer.id);

    const before = snapshot();
    const orderId = await counterAccept(counter.id);
    expectNewNotifications(before, [
      { userId: seller.id, type: "OFFER_ACCEPTED", link: "/vendre/offres" },
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
    ]);
  });

  it("on Buy Now notifies the seller with LISTING_SOLD and both sides with ORDER_FUNDED", async () => {
    const listing = addListing();

    const before = snapshot();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));
    expectNewNotifications(before, [
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
    ]);
  });

  it("on Buy Now auto-cancels a pending buyer offer with OFFER_REJECTED", async () => {
    const otherBuyer = createKycUser(harness.client, {
      email: "notif-buynow-other@example.com",
    });
    fundAm(otherBuyer, 90_000);
    const listing = addListing();
    await createOfferViaApi(listing.id, sessionFor(otherBuyer), 41_000);

    const before = snapshot();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));
    expectNewNotifications(before, [
      { userId: otherBuyer.id, type: "OFFER_REJECTED", linkPattern: AUTO_CANCEL_LINK },
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${orderId}` },
    ]);
  });
});

describe("notification events: order lifecycle", () => {
  it("creates ORDER_SHIPPED only for the buyer on shipment", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));

    const before = snapshot();
    await shipOk(orderId);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "ORDER_SHIPPED", link: `/commandes/${orderId}` },
    ]);
  });

  it("creates ORDER_DELIVERED only for the seller on manual confirmation", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));
    await shipOk(orderId);

    const before = snapshot();
    await confirmOk(orderId);
    expectNewNotifications(before, [
      { userId: seller.id, type: "ORDER_DELIVERED", link: `/commandes/${orderId}` },
    ]);
  });

  it("creates ORDER_DELIVERED only for the seller via the auto-confirm sweep, without duplicates", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));
    await shipOk(orderId);
    const shipped = readOrder(orderId);
    if (shipped.autoConfirmAt === null) {
      throw new Error("expected auto_confirm_at after shipping");
    }

    const before = snapshot();
    harness.setRealNow(shipped.autoConfirmAt);
    await triggerSweep();
    expect(readOrder(orderId).status).toBe("DELIVERED");
    expectNewNotifications(before, [
      { userId: seller.id, type: "ORDER_DELIVERED", link: `/commandes/${orderId}` },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });

  it("creates ORDER_COMPLETED for both sides via the escrow-release sweep, without duplicates", async () => {
    const delivered = await deliveredOrderViaApi("Commande libération séquestre");

    const before = snapshot();
    harness.setRealNow(delivered.disputeWindowEndsAt);
    await triggerSweep();
    expect(readOrder(delivered.orderId).status).toBe("COMPLETED");
    expectNewNotifications(before, [
      { userId: buyer.id, type: "ORDER_COMPLETED", link: `/commandes/${delivered.orderId}` },
      { userId: seller.id, type: "ORDER_COMPLETED", link: `/commandes/${delivered.orderId}` },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });

  it("creates ORDER_CANCELLED only for the seller on buyer cancellation", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));

    const before = snapshot();
    const response = await postOfferAction(`/api/v1/orders/${orderId}/cancel`, sessionFor(buyer));
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: seller.id, type: "ORDER_CANCELLED", link: `/commandes/${orderId}` },
    ]);
  });

  it("creates ORDER_CANCELLED for both sides on admin cancellation", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));

    const before = snapshot();
    const response = await postOfferAction(
      `/api/v1/admin/orders/${orderId}/cancel`,
      sessionFor(admin),
      { reason: "Article non conforme" },
    );
    expect(response.status).toBe(200);
    expectNewNotifications(before, [
      { userId: buyer.id, type: "ORDER_CANCELLED", link: `/commandes/${orderId}` },
      { userId: seller.id, type: "ORDER_CANCELLED", link: `/commandes/${orderId}` },
    ]);
  });

  it("creates ORDER_CANCELLED only for the buyer via the no-ship sweep, without duplicates", async () => {
    const listing = addListing();
    const orderId = await buyNowOk(listing.id, sessionFor(buyer));
    const funded = readOrder(orderId);

    const before = snapshot();
    harness.setRealNow(funded.shipByAt);
    await triggerSweep();
    expect(readOrder(orderId).status).toBe("CANCELLED");
    expectNewNotifications(before, [
      { userId: buyer.id, type: "ORDER_CANCELLED", link: `/commandes/${orderId}` },
    ]);

    const afterFirst = snapshot();
    await triggerSweep();
    expectNewNotifications(afterFirst, []);
  });

  it("creates ORDER_DISPUTED only for the seller when a dispute is opened", async () => {
    const delivered = await deliveredOrderViaApi("Commande litige ouvert");

    const before = snapshot();
    const disputeId = await openDisputeViaApi(delivered.orderId);
    expectNewNotifications(before, [
      { userId: seller.id, type: "ORDER_DISPUTED", link: `/litiges/${disputeId}` },
    ]);
  });

  it.each(["refund", "release", "split"] as const)(
    "creates DISPUTE_RESOLVED for both sides on admin resolution %s",
    async (resolution) => {
      const delivered = await deliveredOrderViaApi(`Commande litige ${resolution}`);
      const disputeId = await openDisputeViaApi(delivered.orderId);

      const before = snapshot();
      const response = await postOfferAction(
        `/api/v1/admin/disputes/${disputeId}/resolve`,
        sessionFor(admin),
        { resolution, note: "Résolution administrative du litige." },
      );
      expect(response.status).toBe(200);

      const expected: ExpectedNotification[] = [
        { userId: buyer.id, type: "DISPUTE_RESOLVED", link: `/litiges/${disputeId}` },
        { userId: seller.id, type: "DISPUTE_RESOLVED", link: `/litiges/${disputeId}` },
      ];
      if (resolution === "release") {
        expected.push(
          { userId: buyer.id, type: "ORDER_COMPLETED", link: `/commandes/${delivered.orderId}` },
          {
            userId: seller.id,
            type: "ORDER_COMPLETED",
            link: `/commandes/${delivered.orderId}`,
          },
        );
      }
      // Split and refund resolve with DISPUTE_RESOLVED only: the exact-delta
      // assertion also proves no ORDER_COMPLETED row was created for them.
      expectNewNotifications(before, expected);
    },
  );

  it("creates REVIEW_RECEIVED only for the seller on review creation", async () => {
    const delivered = await deliveredOrderViaApi("Commande avis vendeur");
    harness.setRealNow(delivered.disputeWindowEndsAt);
    await triggerSweep();
    expect(readOrder(delivered.orderId).status).toBe("COMPLETED");

    const before = snapshot();
    const response = await postOfferAction(
      `/api/v1/orders/${delivered.orderId}/review`,
      sessionFor(buyer),
      { rating: 5, comment: "Excellente transaction." },
    );
    expect(response.status).toBe(201);
    expectNewNotifications(before, [
      { userId: seller.id, type: "REVIEW_RECEIVED", link: `/commandes/${delivered.orderId}` },
    ]);
  });
});

describe("notification atomicity, idempotent replay, and secrets", () => {
  it("creates nothing when offer creation fails for insufficient funds, then succeeds after funding", async () => {
    const poor = createKycUser(harness.client, { email: "notif-poor@example.com" });
    // 40,000 offer + 3,000 shipping + 200 fee = 43,200 needed; fund one minor short.
    fundAm(poor, 43_199);
    const listing = addListing();
    const session = sessionFor(poor);

    const before = snapshot();
    await expectError(
      await postOfferRaw(listing.id, session, OFFER_AMOUNT),
      409,
      "INSUFFICIENT_FUNDS",
    );
    expectNewNotifications(before, []);

    // Positive control: one more minor unit makes the same offer succeed and notify.
    postWelcomeBonus(harness.client, poor.id, 101);
    postBuyAmSetup(harness.client, poor.id, 101);
    const beforeRetry = snapshot();
    const retry = await postOfferRaw(listing.id, session, OFFER_AMOUNT);
    expect(retry.status).toBe(201);
    expectNewNotifications(beforeRetry, [
      { userId: seller.id, type: "OFFER_RECEIVED", link: "/vendre/offres" },
    ]);
  });

  it("creates nothing on a duplicate pending offer", async () => {
    const listing = addListing();
    const session = sessionFor(buyer);

    const beforeFirst = snapshot();
    await createOfferViaApi(listing.id, session);
    expectNewNotifications(beforeFirst, [
      { userId: seller.id, type: "OFFER_RECEIVED", link: "/vendre/offres" },
    ]);

    const beforeDuplicate = snapshot();
    await expectError(
      await postOfferRaw(listing.id, session, OFFER_AMOUNT),
      409,
      "DUPLICATE_OFFER",
    );
    expectNewNotifications(beforeDuplicate, []);
  });

  it("does not duplicate notifications or outbox rows on an idempotent topup replay", async () => {
    const user = createKycUser(harness.client, { email: "notif-replay-topup@example.com" });
    const session = sessionFor(user);
    const idempotencyKey = key();

    const beforeFirst = snapshot();
    const first = await postTopup(session, 5_000, idempotencyKey);
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expectNewNotifications(beforeFirst, [
      { userId: user.id, type: "WALLET_TOPUP", link: "/portefeuille" },
    ]);

    const before = snapshot();
    const replay = await postTopup(session, 5_000, idempotencyKey);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(firstBody);
    expectNewNotifications(before, []);
  });

  it("does not duplicate notifications or outbox rows on an idempotent Buy Now replay", async () => {
    const listing = addListing();
    const session = sessionFor(buyer);
    const idempotencyKey = key();

    const beforeFirst = snapshot();
    const first = await buyNowRaw(listing.id, session, idempotencyKey);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { data: { order: { id: string } } };
    expectNewNotifications(beforeFirst, [
      { userId: seller.id, type: "LISTING_SOLD", link: `/annonces/${listing.id}` },
      { userId: buyer.id, type: "ORDER_FUNDED", link: `/commandes/${firstBody.data.order.id}` },
      { userId: seller.id, type: "ORDER_FUNDED", link: `/commandes/${firstBody.data.order.id}` },
    ]);

    const before = snapshot();
    const replay = await buyNowRaw(listing.id, session, idempotencyKey);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(firstBody);
    expectNewNotifications(before, []);
  });

  it("never puts passwords, hashes, session tokens, raw email tokens, or KYC document paths in notifications or mirrored outbox rows", async () => {
    const email = "notif-secrets@example.com";
    const password = "MotDePasse123";
    const { userId, session } = await registerUser(email, password);
    const verifyToken = tokenFromLink(latestTokenLink(email, "/verifier?"));

    const userRow = harness.client.db.select().from(users).where(eq(users.id, userId)).get();
    if (userRow === undefined) {
      throw new Error("expected the registered user row");
    }

    const verified = await anonPost("/api/v1/auth/verify-email", { token: verifyToken });
    expect(verified.status).toBe(200);

    const submissionId = await submitKyc(
      session,
      kycForm({ idNumber: "CIN-999999", filename: "identite-secrete.jpg" }),
    );
    const submission = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, submissionId))
      .get();
    if (submission === undefined) {
      throw new Error("expected the KYC submission row");
    }
    const reason = "Document illisible ZZREASON";
    await reviewKyc(submissionId, "reject", reason);

    const userNotifications = notificationsFor(userId);
    expect(userNotifications.map((row) => row.type).sort()).toEqual(
      ["EMAIL_VERIFICATION", "KYC_REJECTED", "KYC_SUBMITTED"].sort(),
    );
    const rejected = userNotifications.find((row) => row.type === "KYC_REJECTED");
    expect(rejected?.body).toContain(reason);

    const forbidden = [
      password,
      userRow.passwordHash,
      session.sessionToken,
      session.csrfToken,
      verifyToken,
      submission.documentPath,
      "identite-secrete.jpg",
    ];

    for (const row of allNotifications()) {
      const text = `${row.title}\n${row.body}\n${row.link ?? ""}`;
      for (const secret of forbidden) {
        expect(text, `notification ${row.type} must not contain a secret`).not.toContain(secret);
      }
    }

    const mirrors = getOutbox(harness.client).filter((row) => row.tokenLink === null);
    expect(mirrors).toHaveLength(allNotifications().length);
    for (const row of mirrors) {
      const text = `${row.subject}\n${row.body}`;
      for (const secret of forbidden) {
        expect(text, "outbox subject/body must not contain a secret").not.toContain(secret);
      }
    }
    for (const row of mirrors) {
      const notification = allNotifications().find(
        (item) => item.title === row.subject && item.body === row.body,
      );
      expect(notification, "every mirrored outbox row must match a notification").toBeDefined();
    }
  });
});
