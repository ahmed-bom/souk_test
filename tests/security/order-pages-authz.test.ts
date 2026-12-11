import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, disputes, orders, reviews } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createDispute,
  createKycUser,
  createListing,
  createOrder,
  createTestHttpApp,
  DAY_MS,
  HOUR_MS,
  type ListingRow,
  type OrderRow,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M6 page authorization contract (docs/TESTING.md §5 and §6.2; PLAN.md §5.5,
// §5.6; docs/API.md §8-§9):
// - Anonymous visitors are redirected from every order, dispute, and review page
//   to the login page with the requested path as `next`.
// - Only the order's buyer and seller (plus admin) may read an order page; only the
//   order's parties may read a dispute; only the buyer may open a dispute or leave a
//   review; only an admin may resolve a dispute.
// - A forged SSR POST cannot bypass those checks: the wrong party or an outsider gets
//   a 403 and the order, dispute, review, audit, and ledger rows stay unchanged.
// - Every SSR mutation requires the session-bound CSRF token; a missing token returns
//   the documented 403 `CSRF_INVALID` envelope and changes nothing.
//
// These are page-route tests, not API-route tests: the tests exercise the real Hono
// app, real services, real temporary SQLite, real sessions, and the real CSRF and
// idempotency middleware. The E2E specs cover the happy paths and page visibility;
// this file covers the adversarial POSTs they cannot reach through the rendered forms.

type FixtureOrder = {
  order: OrderRow;
  listing: ListingRow;
};

type StateSnapshot = {
  order: OrderRow;
  audit: number;
  ledger: number;
  disputes: number;
  reviews: number;
};

let harness: TestHttpApp;
let seller: UserRow;
let buyer: UserRow;
let outsider: UserRow;
let admin: UserRow;
let funded: FixtureOrder;
let shipped: FixtureOrder;
let delivered: FixtureOrder;
let completed: FixtureOrder;
let disputed: FixtureOrder;
let disputeId: string;

beforeEach(() => {
  harness = createTestHttpApp();
  seller = createKycUser(harness.client, {
    name: "Omar Vendeur",
    email: "order-pages-seller@example.com",
  });
  buyer = createKycUser(harness.client, {
    name: "Yasmine Acheteuse",
    email: "order-pages-buyer@example.com",
  });
  outsider = createKycUser(harness.client, {
    name: "Intrus Curieux",
    email: "order-pages-outsider@example.com",
  });
  admin = createAdmin(harness.client, { email: "order-pages-admin@example.com" });

  funded = makeOrder("FUNDED");
  shipped = makeOrder("SHIPPED", {
    shippedAt: harness.clock.now() - HOUR_MS,
    autoConfirmAt: harness.clock.now() + 14 * DAY_MS,
  });
  delivered = makeOrder("DELIVERED", deliveredFields());
  completed = makeOrder("COMPLETED", {
    ...deliveredFields(),
    completedAt: harness.clock.now() - HOUR_MS,
  });
  disputed = makeOrder("DISPUTED", deliveredFields());
  disputeId = createDispute(harness.client, {
    order: disputed.order,
    openedBy: buyer,
    reason: "DAMAGED",
    description: "Le colis est arrivé endommagé.",
  }).id;
});

afterEach(() => {
  harness.cleanup();
});

function makeOrder(status: OrderRow["status"], overrides: Partial<OrderRow> = {}): FixtureOrder {
  const now = harness.clock.now();
  const listing = createListing(harness.client, {
    seller,
    now,
    title: `Annonce ${status} confidentielle`,
  });
  const order = createOrder(harness.client, {
    listing,
    buyer,
    status,
    now,
    createdAt: now - DAY_MS,
    shipByAt: now + 3 * DAY_MS,
    ...overrides,
  });
  return { order, listing };
}

function deliveredFields(): Partial<OrderRow> {
  const now = harness.clock.now();
  return {
    shippedAt: now - 2 * DAY_MS,
    deliveredAt: now - DAY_MS,
    autoConfirmAt: now - DAY_MS,
    disputeWindowEndsAt: now + 6 * DAY_MS,
  };
}

function readOrder(id: string): OrderRow {
  const row = harness.client.db.select().from(orders).where(eq(orders.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected order ${id} to exist`);
  }
  return row;
}

function snapshot(orderId: string): StateSnapshot {
  return {
    order: readOrder(orderId),
    audit: countRows(harness.client, "audit_log"),
    ledger: countRows(harness.client, "ledger_transactions"),
    disputes: countRows(harness.client, "disputes"),
    reviews: countRows(harness.client, "reviews"),
  };
}

function form(
  session: AuthSessionCookies,
  fields: Record<string, string> = {},
): Record<string, string> {
  return {
    csrf_token: session.csrfToken,
    idempotency_key: harness.crypto.randomUuid(),
    ...fields,
  };
}

async function expectCsrfError(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  const body = (await response.json()) as { error?: { code?: string } };
  expect(body.error?.code).toBe("CSRF_INVALID");
}

async function expectHtmlForbidden(response: Response, leaked: readonly string[]): Promise<void> {
  expect(response.status).toBe(403);
  expect(response.headers.get("content-type")).toContain("text/html");
  const body = await response.text();
  for (const value of leaked) {
    expect(body, `403 page must not leak ${value}`).not.toContain(value);
  }
}

describe("M6 page authorization", () => {
  it("redirects anonymous visitors from every M6 page to login with the page as next", async () => {
    const targets = [
      "/commandes",
      "/vendre/commandes",
      `/commandes/${funded.order.id}`,
      `/commandes/${funded.order.id}/annuler`,
      `/commandes/${delivered.order.id}/litige`,
      `/litiges/${disputeId}`,
      `/commandes/${completed.order.id}/avis`,
    ];

    for (const target of targets) {
      const response = await request(harness.app, target);
      expect(response.status, target).toBe(303);
      expect(response.headers.get("location"), target).toBe(
        `/connexion?next=${encodeURIComponent(target)}`,
      );
      expect(await response.text(), target).toBe("");
    }
  });

  it("denies non-party reads of orders, disputes, and review pages without leaking data", async () => {
    const intruder = createAuthSession(harness, outsider);
    const targets = [
      `/commandes/${funded.order.id}`,
      `/commandes/${funded.order.id}/annuler`,
      `/commandes/${delivered.order.id}/litige`,
      `/commandes/${completed.order.id}/avis`,
      `/litiges/${disputeId}`,
    ];
    const leaked = [
      funded.listing.title,
      buyer.email,
      seller.email,
      "Le colis est arrivé endommagé.",
    ];

    for (const target of targets) {
      await expectHtmlForbidden(
        await request(harness.app, target, { cookies: intruder.cookies }),
        leaked,
      );
    }
  });

  it("denies forged page actions from the wrong party or an outsider with no side effects", async () => {
    const actor = {
      buyer: createAuthSession(harness, buyer),
      seller: createAuthSession(harness, seller),
      outsider: createAuthSession(harness, outsider),
    };
    const cases: Array<{
      path: string;
      session: AuthSessionCookies;
      fields: Record<string, string>;
      orderId: string;
    }> = [
      {
        path: `/commandes/${funded.order.id}/expedier`,
        session: actor.buyer,
        fields: { carrier: "Amana", tracking_number: "TRK-1" },
        orderId: funded.order.id,
      },
      {
        path: `/commandes/${funded.order.id}/expedier`,
        session: actor.outsider,
        fields: { carrier: "Amana", tracking_number: "TRK-1" },
        orderId: funded.order.id,
      },
      {
        path: `/commandes/${shipped.order.id}/confirmer`,
        session: actor.seller,
        fields: {},
        orderId: shipped.order.id,
      },
      {
        path: `/commandes/${shipped.order.id}/confirmer`,
        session: actor.outsider,
        fields: {},
        orderId: shipped.order.id,
      },
      {
        path: `/commandes/${funded.order.id}/annuler`,
        session: actor.seller,
        fields: {},
        orderId: funded.order.id,
      },
      {
        path: `/commandes/${delivered.order.id}/litige`,
        session: actor.seller,
        fields: { reason: "DAMAGED", description: "Le colis est arrivé endommagé." },
        orderId: delivered.order.id,
      },
      {
        path: `/commandes/${delivered.order.id}/litige`,
        session: actor.outsider,
        fields: { reason: "DAMAGED", description: "Le colis est arrivé endommagé." },
        orderId: delivered.order.id,
      },
      {
        path: `/commandes/${completed.order.id}/avis`,
        session: actor.seller,
        fields: { rating: "5", comment: "Très bien." },
        orderId: completed.order.id,
      },
      {
        path: `/commandes/${completed.order.id}/avis`,
        session: actor.outsider,
        fields: { rating: "5", comment: "Très bien." },
        orderId: completed.order.id,
      },
      {
        path: `/litiges/${disputeId}/resoudre`,
        session: actor.buyer,
        fields: { resolution: "remboursement", note: "Article non conforme." },
        orderId: disputed.order.id,
      },
      {
        path: `/litiges/${disputeId}/resoudre`,
        session: actor.outsider,
        fields: { resolution: "remboursement", note: "Article non conforme." },
        orderId: disputed.order.id,
      },
    ];

    for (const testCase of cases) {
      const before = snapshot(testCase.orderId);
      const response = await request(harness.app, testCase.path, {
        cookies: testCase.session.cookies,
        urlencoded: form(testCase.session, testCase.fields),
      });
      expect(response.status, `${testCase.session.userId} -> ${testCase.path}`).toBe(403);
      expect(snapshot(testCase.orderId), `${testCase.path} must not change state`).toEqual(before);
    }

    const dispute = harness.client.db
      .select()
      .from(disputes)
      .where(eq(disputes.id, disputeId))
      .get();
    expect(dispute?.status).toBe("OPEN");
    expect(
      harness.client.db.select().from(reviews).where(eq(reviews.orderId, completed.order.id)).all(),
    ).toEqual([]);
    expect(
      harness.client.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.entityId, completed.order.id))
        .all(),
    ).toEqual([]);
  });

  it("rejects page mutations without a CSRF token and changes nothing", async () => {
    const buyerSession = createAuthSession(harness, buyer);
    const sellerSession = createAuthSession(harness, seller);
    const adminSession = createAuthSession(harness, admin);
    const cases: Array<{
      path: string;
      session: AuthSessionCookies;
      fields: Record<string, string>;
      orderId: string;
    }> = [
      {
        path: `/commandes/${funded.order.id}/expedier`,
        session: sellerSession,
        fields: { carrier: "Amana", tracking_number: "TRK-1" },
        orderId: funded.order.id,
      },
      {
        path: `/commandes/${shipped.order.id}/confirmer`,
        session: buyerSession,
        fields: {},
        orderId: shipped.order.id,
      },
      {
        path: `/commandes/${funded.order.id}/annuler`,
        session: buyerSession,
        fields: {},
        orderId: funded.order.id,
      },
      {
        path: `/commandes/${delivered.order.id}/litige`,
        session: buyerSession,
        fields: { reason: "DAMAGED", description: "Le colis est arrivé endommagé." },
        orderId: delivered.order.id,
      },
      {
        path: `/commandes/${completed.order.id}/avis`,
        session: buyerSession,
        fields: { rating: "5", comment: "Très bien." },
        orderId: completed.order.id,
      },
      {
        path: `/litiges/${disputeId}/resoudre`,
        session: adminSession,
        fields: { resolution: "remboursement", note: "Article non conforme." },
        orderId: disputed.order.id,
      },
    ];

    for (const testCase of cases) {
      const before = snapshot(testCase.orderId);
      const response = await request(harness.app, testCase.path, {
        cookies: testCase.session.cookies,
        urlencoded: {
          idempotency_key: harness.crypto.randomUuid(),
          ...testCase.fields,
        },
      });
      await expectCsrfError(response);
      expect(snapshot(testCase.orderId), `${testCase.path} must not change state`).toEqual(before);
    }
  });
});
