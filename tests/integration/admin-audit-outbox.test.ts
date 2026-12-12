import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, emailOutbox } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  createUser,
  fetchCsrf,
  getOutbox,
  request,
  type TestHttpApp,
  tokenFromLink,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M7-04 admin audit/outbox contract (manager-pinned, docs/API.md §11):
// - GET /api/v1/admin/audit — Admin only. Query: actor, action, entity_type,
//   entity_id (each exact-match when provided; unknown values yield an empty
//   list with 200, never 422), page (default 1), limit (default 20, max 50;
//   invalid page/limit -> 422 VALIDATION_ERROR). Response 200
//   { data, page, limit, total }. Item shape EXACTLY
//   { id, actor_id (string|null), action, entity_type, entity_id,
//     metadata (parsed JSON object or null), ip (string|null), created_at }.
//   Order: created_at DESC, id DESC.
// - GET /api/v1/admin/outbox — Admin only. Query: page, limit only.
//   Response 200 { data, page, limit, total }. Item shape EXACTLY
//   { id, to_email, subject, body, token_link (string|null),
//     read_at (number|null), created_at }. Order: created_at DESC, id DESC.
//   token_link IS returned to admins (demo tool): a token-issuance row
//   exposes its working link; mirrored notification rows expose null.
// - Read-only: the GETs mutate nothing in audit_log or email_outbox. The
//   harness clock is frozen and every real-flow deadline is in the future
//   relative to it, so the request-start sweep has nothing to do.
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// sessions/CSRF, and the injected clock. No domain, service, or database
// mock. Real-flow rows come from a Buy Now funded order (ORDER_FUNDED),
// an admin suspend (USER_SUSPENDED), a registration verification issuance
// (token outbox row), and a wallet top-up (mirrored outbox row). Direct
// inserts are used only as bulk/pagination preconditions, the established
// notifications-pagination precedent; every expected item is derived from
// the stored DB row, so filter/order/shape bugs cannot hide.

const AUDIT_PATH = "/api/v1/admin/audit";
const OUTBOX_PATH = "/api/v1/admin/outbox";

const AUDIT_KEYS = [
  "action",
  "actor_id",
  "created_at",
  "entity_id",
  "entity_type",
  "id",
  "ip",
  "metadata",
].sort();

const OUTBOX_KEYS = [
  "body",
  "created_at",
  "id",
  "read_at",
  "subject",
  "to_email",
  "token_link",
].sort();

const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;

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

type AuditPage = { data: AuditItem[]; page: number; limit: number; total: number };

type OutboxItem = {
  id: string;
  to_email: string;
  subject: string;
  body: string;
  token_link: string | null;
  read_at: number | null;
  created_at: number;
};

type OutboxPage = { data: OutboxItem[]; page: number; limit: number; total: number };

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type AuditRow = typeof auditLog.$inferSelect;
type OutboxRow = typeof emailOutbox.$inferSelect;

let harness: TestHttpApp;
let admin: UserRow;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  admin = createAdmin(harness.client, { email: "audit-outbox-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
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
  postWelcomeBonus(harness.client, user.id, availableAm + 100);
  postBuyAmSetup(harness.client, user.id, availableAm + 100);
}

function addListing(seller: UserRow): ReturnType<typeof createListingRow> {
  return createListingRow(harness.client, {
    seller,
    askAm: ASK,
    minOfferAm: MIN_OFFER,
    shippingAm: SHIPPING,
    initialAskAm: ASK,
    priceDropEnabled: 0,
    durationDays: 30,
    now: harness.clock.now(),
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
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

function auditItemFromRow(row: AuditRow): AuditItem {
  return {
    id: row.id,
    actor_id: row.actorId,
    action: row.action,
    entity_type: row.entityType,
    entity_id: row.entityId,
    metadata:
      row.metadataJson === null ? null : (JSON.parse(row.metadataJson) as Record<string, unknown>),
    ip: row.ip,
    created_at: row.createdAt,
  };
}

function outboxItemFromRow(row: OutboxRow): OutboxItem {
  return {
    id: row.id,
    to_email: row.toEmail,
    subject: row.subject,
    body: row.body,
    token_link: row.tokenLink,
    read_at: row.readAt,
    created_at: row.createdAt,
  };
}

/** created_at DESC, then id DESC — the pinned order for both endpoints. */
function byPinnedOrder<T extends { createdAt: number; id: string }>(left: T, right: T): number {
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  if (right.id === left.id) {
    return 0;
  }
  return right.id > left.id ? 1 : -1;
}

function expectedAuditItems(rows: readonly AuditRow[]): AuditItem[] {
  return [...rows].sort(byPinnedOrder).map(auditItemFromRow);
}

function expectedOutboxItems(rows: readonly OutboxRow[]): OutboxItem[] {
  return [...rows].sort(byPinnedOrder).map(outboxItemFromRow);
}

function allAuditRows(): AuditRow[] {
  return harness.client.db.select().from(auditLog).all();
}

function auditRowById(id: string): AuditRow {
  const row = harness.client.db.select().from(auditLog).where(eq(auditLog.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected audit row ${id} to exist`);
  }
  return row;
}

function outboxRowById(id: string): OutboxRow {
  const row = harness.client.db.select().from(emailOutbox).where(eq(emailOutbox.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected outbox row ${id} to exist`);
  }
  return row;
}

type AuditFixture = {
  id: string;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadata?: Record<string, unknown> | null;
  ip?: string | null;
  createdAt: number;
};

function insertAuditFixture(fixture: AuditFixture): AuditRow {
  harness.client.db
    .insert(auditLog)
    .values({
      id: fixture.id,
      actorId: fixture.actorId ?? null,
      action: fixture.action,
      entityType: fixture.entityType,
      entityId: fixture.entityId,
      metadataJson: fixture.metadata == null ? null : JSON.stringify(fixture.metadata),
      ip: fixture.ip ?? null,
      createdAt: fixture.createdAt,
    })
    .run();
  return auditRowById(fixture.id);
}

type OutboxFixture = {
  id: string;
  toEmail: string;
  subject: string;
  body: string;
  tokenLink?: string | null;
  readAt?: number | null;
  createdAt: number;
};

function insertOutboxFixture(fixture: OutboxFixture): OutboxRow {
  harness.client.db
    .insert(emailOutbox)
    .values({
      id: fixture.id,
      toEmail: fixture.toEmail,
      subject: fixture.subject,
      body: fixture.body,
      tokenLink: fixture.tokenLink ?? null,
      readAt: fixture.readAt ?? null,
      createdAt: fixture.createdAt,
    })
    .run();
  return outboxRowById(fixture.id);
}

async function getAuditPage(query = ""): Promise<AuditPage> {
  const response = await request(harness.app, `${AUDIT_PATH}${query}`, {
    cookies: adminSession.cookies,
  });
  expect(response.status, `GET ${AUDIT_PATH}${query}`).toBe(200);
  const body = (await response.json()) as AuditPage;
  expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
  for (const item of body.data) {
    expect(Object.keys(item).sort()).toEqual(AUDIT_KEYS);
  }
  return body;
}

async function getOutboxApiPage(query = ""): Promise<OutboxPage> {
  const response = await request(harness.app, `${OUTBOX_PATH}${query}`, {
    cookies: adminSession.cookies,
  });
  expect(response.status, `GET ${OUTBOX_PATH}${query}`).toBe(200);
  const body = (await response.json()) as OutboxPage;
  expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
  for (const item of body.data) {
    expect(Object.keys(item).sort()).toEqual(OUTBOX_KEYS);
  }
  return body;
}

async function buyNowOk(listingId: string, session: AuthSessionCookies): Promise<string> {
  const response = await request(harness.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key() },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { order: { id: string } } };
  return body.data.order.id;
}

async function suspendOk(targetId: string, reason: string): Promise<void> {
  const response = await request(harness.app, `/api/v1/admin/users/${targetId}/suspend`, {
    method: "POST",
    cookies: adminSession.cookies,
    csrf: adminSession.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { reason },
  });
  expect(response.status).toBe(200);
}

async function topupOk(session: AuthSessionCookies, amountMad = 1_000): Promise<void> {
  const response = await request(harness.app, "/api/v1/wallet/topup", {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key() },
    json: { amount_mad: amountMad },
  });
  expect(response.status).toBe(201);
}

async function registerOk(email: string): Promise<string> {
  const csrf = await fetchCsrf(harness.app);
  const response = await request(harness.app, "/api/v1/auth/register", {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: { name: "Karim Haddad", email, password: "Secret123" },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { id: string } };
  return body.data.id;
}

type RealAuditFixture = {
  buyer: UserRow;
  seller: UserRow;
  victim: UserRow;
  orderId: string;
  fundedAuditId: string;
  suspendAuditId: string;
  trimmedReason: string;
};

/**
 * Real-flow audit rows: a Buy Now funded order (ORDER_FUNDED audit, actor
 * is the buyer) and an admin suspension (USER_SUSPENDED audit, actor is the
 * admin). The victim is a plain user with no listings/offers/orders, so the
 * suspension writes exactly its one audit row.
 */
async function buildRealAuditRows(): Promise<RealAuditFixture> {
  const seller = createKycUser(harness.client, { email: "audit-seller@example.com" });
  const buyer = createKycUser(harness.client, { email: "audit-buyer@example.com" });
  fundAm(buyer, 100_000);
  const listing = addListing(seller);
  const orderId = await buyNowOk(listing.id, sessionFor(buyer));

  const fundedRows = allAuditRows().filter(
    (row) => row.action === "ORDER_FUNDED" && row.entityId === orderId,
  );
  expect(fundedRows).toHaveLength(1);
  const funded = fundedRows[0] as AuditRow;
  expect(funded.actorId).toBe(buyer.id);
  expect(funded.entityType).toBe("ORDER");

  const victim = createUser(harness.client, { email: "audit-victim@example.com" });
  const trimmedReason = "Activité frauduleuse suspectée";
  await suspendOk(victim.id, `  ${trimmedReason}  `);

  const suspendRows = allAuditRows().filter(
    (row) => row.action === "USER_SUSPENDED" && row.entityId === victim.id,
  );
  expect(suspendRows).toHaveLength(1);
  const suspended = suspendRows[0] as AuditRow;
  expect(suspended.actorId).toBe(admin.id);
  expect(suspended.entityType).toBe("USER");

  return {
    buyer,
    seller,
    victim,
    orderId,
    fundedAuditId: funded.id,
    suspendAuditId: suspended.id,
    trimmedReason,
  };
}

describe("GET /api/v1/admin/audit and /api/v1/admin/outbox on an empty database", () => {
  it("returns empty pages with the correct page/limit echo for both endpoints", async () => {
    expect(countRows(harness.client, "audit_log")).toBe(0);
    expect(countRows(harness.client, "email_outbox")).toBe(0);

    expect(await getAuditPage()).toEqual({ data: [], page: 1, limit: 20, total: 0 });
    expect(await getOutboxApiPage()).toEqual({ data: [], page: 1, limit: 20, total: 0 });

    expect(await getAuditPage("?page=3&limit=5")).toEqual({
      data: [],
      page: 3,
      limit: 5,
      total: 0,
    });
    expect(await getOutboxApiPage("?page=2&limit=50")).toEqual({
      data: [],
      page: 2,
      limit: 50,
      total: 0,
    });
  });
});

describe("GET /api/v1/admin/audit real-flow rows", () => {
  it("returns ORDER_FUNDED and USER_SUSPENDED rows with exact shape, metadata parsing, ip passthrough, and null-actor rows", async () => {
    const fx = await buildRealAuditRows();
    const base = harness.clock.now();

    const ipRow = insertAuditFixture({
      id: "audit-fixture-ip-row",
      actorId: admin.id,
      action: "TEST_IP_CHECK",
      entityType: "ORDER",
      entityId: "entity-ip",
      metadata: { reason: "contrôle", count: 3, flags: [true, false], nested: { score: 5 } },
      ip: "203.0.113.7",
      createdAt: base - 10_000,
    });
    const nullActorRow = insertAuditFixture({
      id: "audit-fixture-null-actor",
      actorId: null,
      action: "TEST_NULL_ACTOR",
      entityType: "ORDER",
      entityId: "entity-null-actor",
      metadata: null,
      ip: null,
      createdAt: base - 9_000,
    });

    expect(countRows(harness.client, "audit_log")).toBe(4);

    const page = await getAuditPage();
    expect(page).toMatchObject({ page: 1, limit: 20, total: 4 });
    expect(page.data).toEqual(expectedAuditItems(allAuditRows()));

    const byId = new Map(page.data.map((item) => [item.id, item]));

    const funded = byId.get(fx.fundedAuditId);
    expect(funded).toEqual({
      id: fx.fundedAuditId,
      actor_id: fx.buyer.id,
      action: "ORDER_FUNDED",
      entity_type: "ORDER",
      entity_id: fx.orderId,
      metadata: null,
      ip: null,
      created_at: auditRowById(fx.fundedAuditId).createdAt,
    });

    const suspended = byId.get(fx.suspendAuditId);
    expect(suspended).toEqual({
      id: fx.suspendAuditId,
      actor_id: admin.id,
      action: "USER_SUSPENDED",
      entity_type: "USER",
      entity_id: fx.victim.id,
      metadata: { reason: fx.trimmedReason },
      ip: null,
      created_at: auditRowById(fx.suspendAuditId).createdAt,
    });

    // Fixture row: parsed metadata object deep-equal, ip string passthrough.
    expect(byId.get(ipRow.id)).toEqual(auditItemFromRow(ipRow));
    expect(byId.get(ipRow.id)?.metadata).toEqual({
      reason: "contrôle",
      count: 3,
      flags: [true, false],
      nested: { score: 5 },
    });
    expect(byId.get(ipRow.id)?.ip).toBe("203.0.113.7");

    // Null-actor sweep-style row: actor_id and metadata stay null.
    expect(byId.get(nullActorRow.id)).toEqual(auditItemFromRow(nullActorRow));
    expect(byId.get(nullActorRow.id)?.actor_id).toBeNull();
    expect(byId.get(nullActorRow.id)?.metadata).toBeNull();

    // The actor filter is exact and excludes the null-actor row.
    const byBuyer = await getAuditPage(`?actor=${fx.buyer.id}`);
    expect(byBuyer.total).toBe(1);
    expect(byBuyer.data.map((item) => item.id)).toEqual([fx.fundedAuditId]);
    expect(byBuyer.data.every((item) => item.actor_id === fx.buyer.id)).toBe(true);
  });
});

/**
 * Four deterministic fixture rows layered over the two real rows:
 * F1 buyer/TEST_ACTION_X/ORDER/entity-1, F2 buyer/TEST_ACTION_Y/USER/entity-2,
 * F3 admin/TEST_ACTION_X/ORDER/entity-1, F4 null/TEST_ACTION_X/ORDER/entity-9.
 */
function insertAuditFilterFixtures(fx: RealAuditFixture): AuditRow[] {
  const base = harness.clock.now();
  return [
    insertAuditFixture({
      id: "audit-filter-f1",
      actorId: fx.buyer.id,
      action: "TEST_ACTION_X",
      entityType: "ORDER",
      entityId: "entity-1",
      metadata: { tag: "f1" },
      ip: "203.0.113.1",
      createdAt: base - 50_000,
    }),
    insertAuditFixture({
      id: "audit-filter-f2",
      actorId: fx.buyer.id,
      action: "TEST_ACTION_Y",
      entityType: "USER",
      entityId: "entity-2",
      metadata: null,
      ip: null,
      createdAt: base - 40_000,
    }),
    insertAuditFixture({
      id: "audit-filter-f3",
      actorId: admin.id,
      action: "TEST_ACTION_X",
      entityType: "ORDER",
      entityId: "entity-1",
      metadata: { tag: "f3" },
      ip: "203.0.113.3",
      createdAt: base - 30_000,
    }),
    insertAuditFixture({
      id: "audit-filter-f4",
      actorId: null,
      action: "TEST_ACTION_X",
      entityType: "ORDER",
      entityId: "entity-9",
      metadata: null,
      ip: null,
      createdAt: base - 20_000,
    }),
  ];
}

describe("GET /api/v1/admin/audit filters", () => {
  it("applies each exact-match filter alone and returns 200 empty lists for unknown values", async () => {
    const fx = await buildRealAuditRows();
    const [f1, f2, f3, f4] = insertAuditFilterFixtures(fx);
    const f1id = (f1 as AuditRow).id;
    const f2id = (f2 as AuditRow).id;
    const f3id = (f3 as AuditRow).id;
    const f4id = (f4 as AuditRow).id;

    expect(countRows(harness.client, "audit_log")).toBe(6);

    const unfiltered = await getAuditPage();
    expect(unfiltered.total).toBe(6);
    expect(unfiltered.data).toEqual(expectedAuditItems(allAuditRows()));

    async function expectFilterIds(
      query: string,
      expectedIds: readonly string[],
    ): Promise<AuditPage> {
      const page = await getAuditPage(query);
      expect(page.page, query).toBe(1);
      expect(page.limit, query).toBe(20);
      expect(page.total, query).toBe(expectedIds.length);
      expect(page.data.map((item) => item.id).sort(), query).toEqual([...expectedIds].sort());
      // Every returned item must still be the exact DB row, in pinned order
      // restricted to the filtered set.
      expect(page.data, query).toEqual(
        expectedAuditItems(allAuditRows().filter((row) => expectedIds.includes(row.id))),
      );
      return page;
    }

    await expectFilterIds(`?actor=${fx.buyer.id}`, [f1id, f2id, fx.fundedAuditId]);
    await expectFilterIds(`?actor=${admin.id}`, [f3id, fx.suspendAuditId]);
    await expectFilterIds("?action=TEST_ACTION_X", [f1id, f3id, f4id]);
    await expectFilterIds("?action=ORDER_FUNDED", [fx.fundedAuditId]);
    await expectFilterIds("?entity_type=ORDER", [f1id, f3id, f4id, fx.fundedAuditId]);
    await expectFilterIds("?entity_type=USER", [f2id, fx.suspendAuditId]);
    await expectFilterIds("?entity_id=entity-1", [f1id, f3id]);
    await expectFilterIds(`?entity_id=${fx.orderId}`, [fx.fundedAuditId]);
    await expectFilterIds(`?entity_id=${fx.victim.id}`, [fx.suspendAuditId]);

    // Unknown values are a 200 empty list, never a 422. Matching is exact:
    // a lowercase variant of a real action does not match either.
    for (const query of [
      "?actor=no-such-actor",
      "?action=NO_SUCH_ACTION",
      "?action=order_funded",
      "?entity_type=NO_SUCH_TYPE",
      "?entity_type=order",
      "?entity_id=no-such-entity",
      `?action=${encodeURIComponent("' OR '1'='1")}`,
    ]) {
      expect(await getAuditPage(query), query).toEqual({
        data: [],
        page: 1,
        limit: 20,
        total: 0,
      });
    }
    expect(countRows(harness.client, "audit_log")).toBe(6);
  });

  it("intersects combined filters", async () => {
    const fx = await buildRealAuditRows();
    const [f1, f2, f3, f4] = insertAuditFilterFixtures(fx);
    const f1id = (f1 as AuditRow).id;
    const f2id = (f2 as AuditRow).id;
    const f3id = (f3 as AuditRow).id;
    const f4id = (f4 as AuditRow).id;

    expect(countRows(harness.client, "audit_log")).toBe(6);

    async function expectCombined(query: string, expectedIds: readonly string[]): Promise<void> {
      const page = await getAuditPage(query);
      expect(page.total, query).toBe(expectedIds.length);
      expect(page.data.map((item) => item.id).sort(), query).toEqual([...expectedIds].sort());
      expect(page.data, query).toEqual(
        expectedAuditItems(allAuditRows().filter((row) => expectedIds.includes(row.id))),
      );
    }

    await expectCombined(
      `?actor=${fx.buyer.id}&action=TEST_ACTION_X&entity_type=ORDER&entity_id=entity-1`,
      [f1id],
    );
    await expectCombined(`?actor=${fx.buyer.id}&entity_type=USER`, [f2id]);
    await expectCombined(
      `?actor=${admin.id}&action=TEST_ACTION_X&entity_type=ORDER&entity_id=entity-1`,
      [f3id],
    );
    await expectCombined("?action=TEST_ACTION_X&entity_id=entity-9", [f4id]);
    await expectCombined(`?actor=${fx.buyer.id}&action=USER_SUSPENDED`, []);
    await expectCombined(`?actor=${fx.buyer.id}&action=TEST_ACTION_X&entity_id=entity-2`, []);
  });

  it("treats empty-string filter values as absent (manager-pinned)", async () => {
    const fx = await buildRealAuditRows();
    expect(countRows(harness.client, "audit_log")).toBe(2);

    const unfiltered = await getAuditPage();
    expect(unfiltered.total).toBe(2);
    expect(unfiltered.data).toEqual(expectedAuditItems(allAuditRows()));

    // Each empty filter alone, and all of them together, return the
    // unfiltered list rather than exact-matching the empty string.
    for (const query of [
      "?actor=",
      "?action=",
      "?entity_type=",
      "?entity_id=",
      "?actor=&action=&entity_type=&entity_id=",
    ]) {
      expect(await getAuditPage(query), query).toEqual(unfiltered);
    }

    // An empty value does not disable a sibling non-empty filter.
    const mixed = await getAuditPage(`?actor=${fx.buyer.id}&action=`);
    expect(mixed.total).toBe(1);
    expect(mixed.data.map((item) => item.id)).toEqual([fx.fundedAuditId]);
  });
});

describe("GET /api/v1/admin/audit pagination and ordering", () => {
  it("paginates disjoint pages in created_at desc, id desc order and honors the limit cap", async () => {
    const actor = createUser(harness.client, { email: "audit-pagination-actor@example.com" });
    const base = harness.clock.now();
    for (let index = 0; index < 25; index += 1) {
      insertAuditFixture({
        id: `audit-page-${String(index).padStart(2, "0")}`,
        actorId: index % 5 === 0 ? null : actor.id,
        action: `TEST_PAGE_ACTION_${index}`,
        entityType: "ORDER",
        entityId: `entity-page-${index}`,
        metadata: index % 2 === 0 ? null : { index },
        ip: index % 3 === 0 ? `203.0.113.${index}` : null,
        createdAt: base - 100_000 + index * 1_000,
      });
    }
    expect(countRows(harness.client, "audit_log")).toBe(25);

    const page1 = await getAuditPage("?page=1&limit=10");
    const page2 = await getAuditPage("?page=2&limit=10");
    const page3 = await getAuditPage("?page=3&limit=10");
    const page4 = await getAuditPage("?page=4&limit=10");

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
    expect(page4).toEqual({ data: [], page: 4, limit: 10, total: 25 });

    const idsOf = (page: AuditPage): string[] => page.data.map((item) => item.id);
    expect(idsOf(page1)).toEqual(
      Array.from({ length: 10 }, (_, index) => `audit-page-${String(24 - index).padStart(2, "0")}`),
    );
    expect(idsOf(page2)).toEqual(
      Array.from({ length: 10 }, (_, index) => `audit-page-${String(14 - index).padStart(2, "0")}`),
    );
    expect(idsOf(page3)).toEqual(
      Array.from({ length: 5 }, (_, index) => `audit-page-${String(4 - index).padStart(2, "0")}`),
    );

    const seen = new Set([...idsOf(page1), ...idsOf(page2), ...idsOf(page3)]);
    expect(seen.size).toBe(25);
    expect([...page1.data, ...page2.data, ...page3.data]).toEqual(
      expectedAuditItems(allAuditRows()),
    );

    const defaults = await getAuditPage();
    expect(defaults).toMatchObject({ page: 1, limit: 20, total: 25 });
    expect(defaults.data).toHaveLength(20);

    const maximum = await getAuditPage("?limit=50");
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(25);
    expect(maximum.data).toEqual(expectedAuditItems(allAuditRows()));

    // Tie-break: identical created_at orders by id DESC, not by insertion
    // order (rowid). Insert -b first and -a second: rowid order would put
    // -a first, the pinned id-DESC order puts -b first.
    insertAuditFixture({
      id: "audit-tie-b",
      actorId: actor.id,
      action: "TEST_TIE",
      entityType: "ORDER",
      entityId: "entity-tie",
      metadata: null,
      ip: null,
      createdAt: base,
    });
    insertAuditFixture({
      id: "audit-tie-a",
      actorId: actor.id,
      action: "TEST_TIE",
      entityType: "ORDER",
      entityId: "entity-tie",
      metadata: null,
      ip: null,
      createdAt: base,
    });

    const withTies = await getAuditPage("?limit=50");
    expect(withTies.total).toBe(27);
    expect(withTies.data.slice(0, 2).map((item) => item.id)).toEqual([
      "audit-tie-b",
      "audit-tie-a",
    ]);
    expect(withTies.data).toEqual(expectedAuditItems(allAuditRows()));
  });

  it.each([
    "page=0",
    "page=-1",
    "page=abc",
    "page=1.5",
    "limit=0",
    "limit=-1",
    "limit=abc",
    "limit=1.5",
    "limit=51",
  ])("rejects invalid audit pagination (%s) with 422 VALIDATION_ERROR", async (query) => {
    const response = await request(harness.app, `${AUDIT_PATH}?${query}`, {
      cookies: adminSession.cookies,
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });
});

describe("GET /api/v1/admin/outbox real-flow rows", () => {
  it("returns the registration token row with its working link and the top-up mirrored row with a null token_link", async () => {
    const registerEmail = "outbox-register@example.com";
    await registerOk(registerEmail);

    const tokenRows = getOutbox(harness.client).filter(
      (row) => row.toEmail === registerEmail && row.tokenLink !== null,
    );
    expect(tokenRows).toHaveLength(1);
    const tokenRow = tokenRows[0] as OutboxRow;
    expect(tokenRow.tokenLink).toContain("token=");

    const buyer = createKycUser(harness.client, { email: "outbox-buyer@example.com" });
    const beforeIds = new Set(getOutbox(harness.client).map((row) => row.id));
    await topupOk(sessionFor(buyer));

    const freshRows = getOutbox(harness.client).filter((row) => !beforeIds.has(row.id));
    expect(freshRows).toHaveLength(1);
    const mirroredRow = freshRows[0] as OutboxRow;
    expect(mirroredRow.toEmail).toBe("outbox-buyer@example.com");
    expect(mirroredRow.tokenLink).toBeNull();
    expect(mirroredRow.subject.trim().length).toBeGreaterThan(0);
    expect(mirroredRow.body.trim().length).toBeGreaterThan(0);
    expect(mirroredRow.subject).toMatch(/[A-Za-zÀ-ÿ]/);
    expect(mirroredRow.body).toMatch(/[A-Za-zÀ-ÿ]/);
    expect(mirroredRow.readAt).toBeNull();

    expect(countRows(harness.client, "email_outbox")).toBe(2);

    const page = await getOutboxApiPage();
    expect(page).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(page.data).toEqual(expectedOutboxItems(getOutbox(harness.client)));

    const byId = new Map(page.data.map((item) => [item.id, item]));

    const tokenItem = byId.get(tokenRow.id);
    expect(tokenItem).toEqual(outboxItemFromRow(tokenRow));
    expect(tokenItem?.token_link).toBe(tokenRow.tokenLink);
    expect(tokenItem?.token_link).not.toBeNull();
    expect(tokenFromLink(tokenItem?.token_link)).toBeTypeOf("string");
    expect(tokenFromLink(tokenItem?.token_link).length).toBeGreaterThan(0);
    expect(tokenItem?.read_at).toBeNull();

    const mirroredItem = byId.get(mirroredRow.id);
    expect(mirroredItem).toEqual(outboxItemFromRow(mirroredRow));
    expect(mirroredItem?.token_link).toBeNull();
    expect(mirroredItem?.to_email).toBe("outbox-buyer@example.com");
    expect(mirroredItem?.subject).toBe(mirroredRow.subject);
    expect(mirroredItem?.body).toBe(mirroredRow.body);
  });
});

describe("GET /api/v1/admin/outbox pagination and ordering", () => {
  it("paginates disjoint pages newest-first with exact item mapping", async () => {
    const base = harness.clock.now();
    const fixtureRows: OutboxRow[] = [];
    for (let index = 0; index < 25; index += 1) {
      const createdAt = base - 100_000 + index * 1_000;
      fixtureRows.push(
        insertOutboxFixture({
          id: `outbox-page-${String(index).padStart(2, "0")}`,
          toEmail: `fixture-${index}@example.com`,
          subject: `Objet de test ${index}`,
          body: `Corps du message de test ${index}.`,
          tokenLink:
            index % 3 === 0 ? `https://souk.example/verifier?token=fixture-token-${index}` : null,
          readAt: index % 4 === 0 ? createdAt + 500 : null,
          createdAt,
        }),
      );
    }
    expect(countRows(harness.client, "email_outbox")).toBe(25);

    const page1 = await getOutboxApiPage("?page=1&limit=10");
    const page2 = await getOutboxApiPage("?page=2&limit=10");
    const page3 = await getOutboxApiPage("?page=3&limit=10");
    const page4 = await getOutboxApiPage("?page=4&limit=10");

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
    expect(page4).toEqual({ data: [], page: 4, limit: 10, total: 25 });

    const idsOf = (page: OutboxPage): string[] => page.data.map((item) => item.id);
    expect(idsOf(page1)).toEqual(
      Array.from(
        { length: 10 },
        (_, index) => `outbox-page-${String(24 - index).padStart(2, "0")}`,
      ),
    );
    expect(idsOf(page2)).toEqual(
      Array.from(
        { length: 10 },
        (_, index) => `outbox-page-${String(14 - index).padStart(2, "0")}`,
      ),
    );
    expect(idsOf(page3)).toEqual(
      Array.from({ length: 5 }, (_, index) => `outbox-page-${String(4 - index).padStart(2, "0")}`),
    );

    const seen = new Set([...idsOf(page1), ...idsOf(page2), ...idsOf(page3)]);
    expect(seen.size).toBe(25);
    expect([...page1.data, ...page2.data, ...page3.data]).toEqual(expectedOutboxItems(fixtureRows));

    const defaults = await getOutboxApiPage();
    expect(defaults).toMatchObject({ page: 1, limit: 20, total: 25 });
    expect(defaults.data).toHaveLength(20);

    const maximum = await getOutboxApiPage("?limit=50");
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(25);

    // Tie-break: identical created_at orders by id DESC, not insertion
    // order. Insert -b first and -a second on purpose.
    insertOutboxFixture({
      id: "outbox-tie-b",
      toEmail: "tie-b@example.com",
      subject: "Objet égalité b",
      body: "Corps du message d'égalité b.",
      tokenLink: null,
      readAt: null,
      createdAt: base,
    });
    insertOutboxFixture({
      id: "outbox-tie-a",
      toEmail: "tie-a@example.com",
      subject: "Objet égalité a",
      body: "Corps du message d'égalité a.",
      tokenLink: null,
      readAt: null,
      createdAt: base,
    });

    const withTies = await getOutboxApiPage("?limit=50");
    expect(withTies.total).toBe(27);
    expect(withTies.data.slice(0, 2).map((item) => item.id)).toEqual([
      "outbox-tie-b",
      "outbox-tie-a",
    ]);
    expect(withTies.data).toEqual(expectedOutboxItems(getOutbox(harness.client)));
  });

  it.each([
    "page=0",
    "page=-1",
    "page=abc",
    "page=1.5",
    "limit=0",
    "limit=-1",
    "limit=abc",
    "limit=1.5",
    "limit=51",
  ])("rejects invalid outbox pagination (%s) with 422 VALIDATION_ERROR", async (query) => {
    const response = await request(harness.app, `${OUTBOX_PATH}?${query}`, {
      cookies: adminSession.cookies,
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });
});

describe("admin audit/outbox GETs are read-only", () => {
  it("mutates neither audit_log nor email_outbox across filtered and paginated GETs", async () => {
    const fx = await buildRealAuditRows();
    const base = harness.clock.now();
    insertAuditFixture({
      id: "audit-readonly-fixture",
      actorId: fx.buyer.id,
      action: "TEST_READONLY",
      entityType: "ORDER",
      entityId: fx.orderId,
      metadata: { tag: "readonly" },
      ip: "203.0.113.42",
      createdAt: base - 5_000,
    });
    insertOutboxFixture({
      id: "outbox-readonly-fixture",
      toEmail: "readonly@example.com",
      subject: "Objet en lecture seule",
      body: "Corps en lecture seule.",
      tokenLink: null,
      readAt: null,
      createdAt: base - 5_000,
    });

    function snapshot(): {
      auditIds: string[];
      outboxIds: string[];
      audit: number;
      outbox: number;
    } {
      return {
        auditIds: allAuditRows()
          .map((row) => row.id)
          .sort(),
        outboxIds: getOutbox(harness.client)
          .map((row) => row.id)
          .sort(),
        audit: countRows(harness.client, "audit_log"),
        outbox: countRows(harness.client, "email_outbox"),
      };
    }

    const before = snapshot();
    expect(before.audit).toBe(3);
    expect(before.outbox).toBeGreaterThanOrEqual(2);

    const auditDefault = await getAuditPage();
    expect(auditDefault.total).toBe(before.audit);
    const auditFiltered = await getAuditPage(`?actor=${fx.buyer.id}`);
    expect(auditFiltered.data.every((item) => item.actor_id === fx.buyer.id)).toBe(true);
    const auditPaged = await getAuditPage("?page=2&limit=1");
    expect(auditPaged).toMatchObject({ page: 2, limit: 1, total: before.audit });
    expect(snapshot()).toEqual(before);

    const outboxDefault = await getOutboxApiPage();
    expect(outboxDefault.total).toBe(before.outbox);
    const outboxPaged = await getOutboxApiPage("?page=2&limit=2");
    expect(outboxPaged).toMatchObject({ page: 2, limit: 2, total: before.outbox });
    expect(snapshot()).toEqual(before);
  });
});
