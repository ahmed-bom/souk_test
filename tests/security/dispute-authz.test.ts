import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disputes, orders } from "../../src/db/schema.js";
import {
  DISPUTE_KEYS,
  DISPUTE_ORDER_KEYS,
  unwrapDispute,
  unwrapDisputeList,
} from "../helpers/disputes.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createDispute,
  createKycUser,
  createListing as createListingRow,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  DAY_MS,
  HOUR_MS,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M6-05 dispute security contract (manager-pinned, PLAN.md §9, §10; docs/API.md §1.4,
// §1.6, §1.7, §1.8, §9; docs/TESTING.md §5, §6.2, §6.3, §6.10):
// - Opening a dispute is limited to the order buyer; resolving is admin-only. Anyone
//   else authenticated -> 403 FORBIDDEN. Anonymous or suspended -> 401 UNAUTHENTICATED.
//   Unknown order or dispute ids -> 404 NOT_FOUND without leaking the id.
// - Reads are scoped: buyers and sellers see only disputes on their own orders; admins
//   see all. A non-party detail read -> 403 FORBIDDEN; unknown -> 404 NOT_FOUND.
// - Both POSTs require the session-bound CSRF token. Missing, wrong, another session's
//   token, and a cross-origin request -> 403 CSRF_INVALID.
// - Both POSTs require a UUID Idempotency-Key. Missing or malformed -> 422
//   VALIDATION_ERROR. Same key + different payload -> 409 IDEMPOTENCY_CONFLICT. Same key
//   + same payload replays the stored response without a second dispute or ledger write.
// - Every rejection leaves the order, disputes, audit rows, idempotency rows, and ledger
//   rows unchanged.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. Factory orders/disputes are read-only preconditions
// for the security matrix; no domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type CallAuth = {
  session: AuthSessionCookies | null;
  cookies?: Record<string, string | undefined>;
  csrf?: string | null;
  origin?: string;
};

type StateSnapshot = {
  order: OrderRow;
  disputes: Array<typeof disputes.$inferSelect>;
  audit: number;
  idempotency: number;
  ledgerTransactions: number;
  ledgerEntries: number;
};

const DEFAULT_DESCRIPTION = "Le cadre présente une fissure sur le tube diagonal.";
const RESOLVE_BODY = {
  resolution: "refund",
  note: "Remboursement intégral après constat.",
} as const;

let harness: TestHttpApp;
let seller: UserRow;
let sellerSession: AuthSessionCookies;
let buyer: UserRow;
let buyerSession: AuthSessionCookies;
let otherBuyer: UserRow;
let otherBuyerSession: AuthSessionCookies;
let otherSeller: UserRow;
let otherSellerSession: AuthSessionCookies;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let suspendedSession: AuthSessionCookies;
let deliveredOrder: OrderRow;
let disputedOrder: OrderRow;
let openDispute: typeof disputes.$inferSelect;
let foreignOrder: OrderRow;
let foreignDispute: typeof disputes.$inferSelect;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Vendeur Litiges",
    email: "order-disputes-authz-seller@example.com",
  });
  sellerSession = createAuthSession(harness, seller);
  buyer = createKycUser(harness.client, {
    name: "Acheteur Litiges",
    email: "order-disputes-authz-buyer@example.com",
  });
  buyerSession = createAuthSession(harness, buyer);
  otherBuyer = createKycUser(harness.client, {
    name: "Acheteur Intrus",
    email: "order-disputes-authz-other-buyer@example.com",
  });
  otherBuyerSession = createAuthSession(harness, otherBuyer);
  otherSeller = createKycUser(harness.client, {
    name: "Vendeur Intrus",
    email: "order-disputes-authz-other-seller@example.com",
  });
  otherSellerSession = createAuthSession(harness, otherSeller);
  admin = createAdmin(harness.client, {
    name: "Admin Litiges",
    email: "order-disputes-authz-admin@example.com",
  });
  adminSession = createAuthSession(harness, admin);
  const suspended = createSuspendedUser(harness.client, {
    email: "order-disputes-authz-suspended@example.com",
    kycStatus: "APPROVED",
  });
  suspendedSession = createAuthSession(harness, suspended);

  const now = harness.clock.now();
  const deliveredListing = createListingRow(harness.client, {
    seller,
    title: "Annonce litige livrée",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });
  deliveredOrder = createOrder(harness.client, {
    listing: deliveredListing,
    buyer,
    status: "DELIVERED",
    now,
    createdAt: now - 2 * HOUR_MS,
    shipByAt: now + DAY_MS,
    deliveredAt: now - HOUR_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  });

  const disputedListing = createListingRow(harness.client, {
    seller,
    title: "Annonce litige ouverte",
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });
  disputedOrder = createOrder(harness.client, {
    listing: disputedListing,
    buyer,
    status: "DISPUTED",
    now,
    createdAt: now - 3 * HOUR_MS,
    shipByAt: now + DAY_MS,
    deliveredAt: now - 2 * HOUR_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  });
  openDispute = createDispute(harness.client, {
    order: disputedOrder,
    openedBy: buyer,
    createdAt: now - HOUR_MS,
  });

  const foreignListing = createListingRow(harness.client, {
    seller: otherSeller,
    title: "Annonce litige tierce",
    askAm: 40_000,
    minOfferAm: 20_000,
    shippingAm: 2_000,
    initialAskAm: 40_000,
    priceDropEnabled: 0,
    durationDays: 30,
  });
  foreignOrder = createOrder(harness.client, {
    listing: foreignListing,
    buyer: otherBuyer,
    status: "DISPUTED",
    now,
    createdAt: now - 2 * HOUR_MS,
    shipByAt: now + DAY_MS,
    deliveredAt: now - HOUR_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  });
  foreignDispute = createDispute(harness.client, {
    order: foreignOrder,
    openedBy: otherBuyer,
    createdAt: now - 30 * 60_000,
    description: "Objet différent de l'annonce, rayures profondes.",
  });
});

afterEach(() => {
  harness.cleanup();
});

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

function readOrder(orderId: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (row === undefined) {
    throw new Error(`expected order ${orderId} to exist`);
  }
  return row;
}

function disputesForOrder(orderId: string): Array<typeof disputes.$inferSelect> {
  return harness.client.db
    .select()
    .from(disputes)
    .where(eq(disputes.orderId, orderId))
    .orderBy(asc(disputes.createdAt), asc(disputes.id))
    .all();
}

function globalCounts(): Omit<StateSnapshot, "order" | "disputes"> {
  return {
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    ledgerEntries: countRows(harness.client, "ledger_entries"),
  };
}

function snapshotState(orderId: string): StateSnapshot {
  return { order: readOrder(orderId), disputes: disputesForOrder(orderId), ...globalCounts() };
}

function asCallAuth(auth: CallAuth | AuthSessionCookies): CallAuth {
  return "session" in auth ? auth : { session: auth };
}

function callOptions(
  authInput: CallAuth | AuthSessionCookies,
  key: string | null,
  extra: { json?: unknown } = {},
): Parameters<typeof request>[2] {
  const auth = asCallAuth(authInput);
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return {
    method: "POST",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    ...(extra.json === undefined ? {} : { json: extra.json }),
  };
}

async function postDispute(
  auth: CallAuth | AuthSessionCookies,
  options: { orderId?: string; key?: string | null; json?: unknown } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  return request(
    harness.app,
    `/api/v1/orders/${options.orderId ?? deliveredOrder.id}/dispute`,
    callOptions(auth, key, {
      json:
        options.json ?? ({ reason: "NOT_AS_DESCRIBED", description: DEFAULT_DESCRIPTION } as const),
    }),
  );
}

async function postResolve(
  auth: CallAuth | AuthSessionCookies,
  options: { disputeId?: string; key?: string | null; json?: unknown } = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  return request(
    harness.app,
    `/api/v1/admin/disputes/${options.disputeId ?? openDispute.id}/resolve`,
    callOptions(auth, key, { json: options.json ?? RESOLVE_BODY }),
  );
}

function getResponse(
  path: string,
  auth: { session?: AuthSessionCookies | null; cookies?: Record<string, string | undefined> },
): Promise<Response> {
  const cookies = auth.cookies ?? auth.session?.cookies;
  return request(harness.app, path, cookies === undefined ? {} : { cookies });
}

describe("dispute authentication", () => {
  it("denies anonymous and suspended sessions with 401 on every dispute endpoint", async () => {
    const csrf = harness.crypto.randomUuid();
    const anonymousCsrf = {
      session: null,
      cookies: { [CSRF_COOKIE]: csrf },
      csrf,
    } as const;

    for (const auth of [anonymousCsrf, { session: suspendedSession }] as const) {
      const createBefore = snapshotState(deliveredOrder.id);
      await expectError(await postDispute(auth), 401, "UNAUTHENTICATED");
      expect(snapshotState(deliveredOrder.id)).toEqual(createBefore);

      const resolveBefore = snapshotState(disputedOrder.id);
      await expectError(await postResolve(auth), 401, "UNAUTHENTICATED");
      expect(snapshotState(disputedOrder.id)).toEqual(resolveBefore);

      await expectError(
        await getResponse("/api/v1/disputes", auth.session === null ? {} : auth),
        401,
        "UNAUTHENTICATED",
      );
      await expectError(
        await getResponse(`/api/v1/disputes/${openDispute.id}`, auth.session === null ? {} : auth),
        401,
        "UNAUTHENTICATED",
      );
    }
  });
});

describe("dispute ownership", () => {
  it("lets only the order buyer open a dispute and hides unknown orders", async () => {
    const before = snapshotState(deliveredOrder.id);

    for (const auth of [
      sellerSession,
      otherBuyerSession,
      otherSellerSession,
      adminSession,
    ] as const) {
      await expectError(await postDispute(auth), 403, "FORBIDDEN");
      expect(snapshotState(deliveredOrder.id)).toEqual(before);
    }

    expect(readOrder(deliveredOrder.id).status).toBe("DELIVERED");
    expect(disputesForOrder(deliveredOrder.id)).toEqual([]);

    const unknown = harness.crypto.randomUuid();
    const countsBefore = globalCounts();
    const body = await expectError(
      await postDispute(buyerSession, { orderId: unknown }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(globalCounts()).toEqual(countsBefore);
  });

  it("lets only an admin resolve and hides unknown disputes", async () => {
    const before = snapshotState(disputedOrder.id);

    for (const auth of [
      buyerSession,
      sellerSession,
      otherBuyerSession,
      otherSellerSession,
    ] as const) {
      await expectError(await postResolve(auth), 403, "FORBIDDEN");
      expect(snapshotState(disputedOrder.id)).toEqual(before);
    }

    const unknown = harness.crypto.randomUuid();
    const countsBefore = globalCounts();
    const body = await expectError(
      await postResolve(adminSession, { disputeId: unknown }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(body)).not.toContain(unknown);
    expect(globalCounts()).toEqual(countsBefore);
  });

  it("scopes the list and detail reads to the parties or an admin", async () => {
    const buyerList = unwrapDisputeList(
      await (async () => {
        const response = await getResponse("/api/v1/disputes", { session: buyerSession });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(buyerList.total).toBe(1);
    expect(buyerList.data.map((item) => item.id)).toEqual([openDispute.id]);

    const sellerList = unwrapDisputeList(
      await (async () => {
        const response = await getResponse("/api/v1/disputes", { session: sellerSession });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(sellerList.total).toBe(1);
    expect(sellerList.data.map((item) => item.id)).toEqual([openDispute.id]);

    const otherBuyerList = unwrapDisputeList(
      await (async () => {
        const response = await getResponse("/api/v1/disputes", { session: otherBuyerSession });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(otherBuyerList.total).toBe(1);
    expect(otherBuyerList.data.map((item) => item.id)).toEqual([foreignDispute.id]);

    const adminList = unwrapDisputeList(
      await (async () => {
        const response = await getResponse("/api/v1/disputes", { session: adminSession });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(adminList.total).toBe(2);
    expect(adminList.data.map((item) => item.id)).toEqual([foreignDispute.id, openDispute.id]);

    const ownDetail = unwrapDispute(
      await (async () => {
        const response = await getResponse(`/api/v1/disputes/${openDispute.id}`, {
          session: buyerSession,
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<unknown>;
      })(),
    );
    expect(Object.keys(ownDetail).sort()).toEqual([...DISPUTE_KEYS].sort());
    expect(ownDetail.resolved_by).toBeNull();
    expect(ownDetail.resolved_by_name).toBeNull();
    expect(Object.keys(ownDetail.order).sort()).toEqual([...DISPUTE_ORDER_KEYS].sort());

    for (const auth of [buyerSession, sellerSession]) {
      const body = await expectError(
        await getResponse(`/api/v1/disputes/${foreignDispute.id}`, { session: auth }),
        403,
        "FORBIDDEN",
      );
      expect(JSON.stringify(body)).not.toContain(foreignDispute.id);
      expect(JSON.stringify(body)).not.toContain(foreignOrder.id);
    }

    for (const auth of [otherBuyerSession, otherSellerSession, adminSession]) {
      const detail = unwrapDispute(
        await (async () => {
          const response = await getResponse(`/api/v1/disputes/${foreignDispute.id}`, {
            session: auth,
          });
          expect(response.status).toBe(200);
          return response.json() as Promise<unknown>;
        })(),
      );
      expect(detail.id).toBe(foreignDispute.id);
      expect(detail.order_id).toBe(foreignOrder.id);
    }

    const unknown = harness.crypto.randomUuid();
    const missing = await expectError(
      await getResponse(`/api/v1/disputes/${unknown}`, { session: adminSession }),
      404,
      "NOT_FOUND",
    );
    expect(JSON.stringify(missing)).not.toContain(unknown);
  });

  it("rejects invalid list filters with 422 VALIDATION_ERROR", async () => {
    for (const query of ["role=admin", "status=bogus", "page=0", "limit=0", "limit=51"] as const) {
      await expectError(
        await getResponse(`/api/v1/disputes?${query}`, { session: adminSession }),
        422,
        "VALIDATION_ERROR",
      );
    }
  });
});

describe("dispute CSRF protection", () => {
  it("requires the session-bound CSRF token to open a dispute", async () => {
    const before = snapshotState(deliveredOrder.id);

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(await postDispute(buyerSession, { key: null }), 422, "VALIDATION_ERROR");
    expect(snapshotState(deliveredOrder.id)).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: buyerSession, csrf: null }],
      ["wrong token", { session: buyerSession, csrf: "wrong-token" }],
      ["another session token", { session: buyerSession, csrf: sellerSession.csrfToken }],
      ["cross-origin request", { session: buyerSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postDispute(auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(deliveredOrder.id), label).toEqual(before);
    }
  });

  it("requires the session-bound CSRF token to resolve a dispute", async () => {
    const before = snapshotState(disputedOrder.id);

    // Control: valid CSRF reaches the route and fails only on the missing key.
    await expectError(await postResolve(adminSession, { key: null }), 422, "VALIDATION_ERROR");
    expect(snapshotState(disputedOrder.id)).toEqual(before);

    const cases: ReadonlyArray<readonly [string, CallAuth]> = [
      ["missing token", { session: adminSession, csrf: null }],
      ["wrong token", { session: adminSession, csrf: "wrong-token" }],
      ["another session token", { session: adminSession, csrf: buyerSession.csrfToken }],
      ["cross-origin request", { session: adminSession, origin: "https://evil.example" }],
    ];

    for (const [label, auth] of cases) {
      const response = await postResolve(auth);
      expect(response.status, label).toBe(403);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code, label).toBe("CSRF_INVALID");
      expect(snapshotState(disputedOrder.id), label).toEqual(before);
    }
  });
});

describe("dispute idempotency", () => {
  it("requires a UUID Idempotency-Key on both actions with no side effects", async () => {
    for (const key of [null, "", "not-a-uuid"] as const) {
      const createBefore = snapshotState(deliveredOrder.id);
      await expectError(await postDispute(buyerSession, { key }), 422, "VALIDATION_ERROR");
      expect(snapshotState(deliveredOrder.id)).toEqual(createBefore);

      const resolveBefore = snapshotState(disputedOrder.id);
      await expectError(await postResolve(adminSession, { key }), 422, "VALIDATION_ERROR");
      expect(snapshotState(disputedOrder.id)).toEqual(resolveBefore);
    }
  });

  it("rejects the same create key with a different payload as 409 without side effects", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postDispute(buyerSession, { key });
    expect(first.status).toBe(201);
    expect(disputesForOrder(deliveredOrder.id)).toHaveLength(1);

    const before = snapshotState(deliveredOrder.id);
    await expectError(
      await postDispute(buyerSession, {
        key,
        json: { reason: "DAMAGED", description: DEFAULT_DESCRIPTION },
      }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );
    expect(snapshotState(deliveredOrder.id)).toEqual(before);
  });

  it("replays an identical create without a second dispute", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postDispute(buyerSession, { key });
    expect(first.status).toBe(201);
    const firstText = await first.text();

    const before = snapshotState(deliveredOrder.id);
    const replay = await postDispute(buyerSession, { key });
    expect(replay.status).toBe(201);
    expect(await replay.text()).toBe(firstText);
    expect(snapshotState(deliveredOrder.id)).toEqual(before);
    expect(disputesForOrder(deliveredOrder.id)).toHaveLength(1);
  });

  it("replays an identical resolve without a second ledger write", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postResolve(adminSession, { key });
    expect(first.status).toBe(200);
    const firstText = await first.text();

    const before = snapshotState(disputedOrder.id);
    const replay = await postResolve(adminSession, { key });
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe(firstText);
    expect(snapshotState(disputedOrder.id)).toEqual(before);

    await expectError(
      await postResolve(adminSession, {
        key,
        json: { resolution: "release", note: RESOLVE_BODY.note },
      }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );
    expect(snapshotState(disputedOrder.id)).toEqual(before);
  });
});
