import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings, offers, sessions } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createSuspendedUser,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  postBuyAmSetup,
  postOfferHold,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M7-03 admin-users authz contract (manager-pinned, PLAN.md §5.1, §10.3;
// docs/API.md §11):
// - All four endpoints (GET list, GET detail, POST suspend, POST unsuspend) are
//   Admin-only. Anonymous -> 401 UNAUTHENTICATED (with a valid anonymous CSRF
//   token on the POSTs, so the authz result is measured, not masked by CSRF).
// - Authenticated non-admins (KYC buyer, seller, unverified user) -> 403
//   FORBIDDEN with no user data leaked in the error body.
// - A suspended admin's session is revoked on load -> 401 on every endpoint.
// - Missing/wrong CSRF on suspend/unsuspend -> 403 CSRF_INVALID with zero state
//   change (target status, sessions, listing, offer, balances, ledger, audit,
//   notifications, and outbox all unchanged).
// - Admin positive control: GET list/detail succeed (200).
//
// Tests use the real app, real services, real temporary SQLite, real sessions/
// CSRF, and the injected clock. The pending offer precondition uses a factory
// row plus a real ledger hold posting (the lifecycle-suite pattern); the CSRF
// assertions measure change from that snapshot. No mocks.

const TARGET_PASSWORD_HASH = "scrypt$sentinel-admin-users-authz-hash";

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type Fixture = {
  admin: UserRow;
  adminSession: AuthSessionCookies;
  target: UserRow;
  targetSession: AuthSessionCookies;
  buyer: UserRow;
  listingId: string;
  offerId: string;
  suspendedAdminSession: AuthSessionCookies;
  nonAdminSessions: Array<{ label: string; session: AuthSessionCookies }>;
};

let harness: TestHttpApp;
let fixture: Fixture;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  const now = harness.clock.now();

  const admin = createAdmin(harness.client, { email: "users-authz-admin@example.com" });
  const target = createKycUser(harness.client, {
    email: "users-authz-target@example.com",
    name: "Cible Protégée",
    passwordHash: TARGET_PASSWORD_HASH,
  });
  const buyer = createKycUser(harness.client, { email: "users-authz-buyer@example.com" });
  postWelcomeBonus(harness.client, buyer.id, 100_000);
  postBuyAmSetup(harness.client, buyer.id, 100_000);

  const sellerActor = createKycUser(harness.client, {
    email: "users-authz-seller@example.com",
  });
  const listing = createListingRow(harness.client, {
    seller: target,
    category: "cat_electronique",
    now,
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 50_000,
    priceDropEnabled: 0,
  });
  const offer = createOffer(harness.client, {
    listing,
    buyer,
    amount: 40_000,
    now,
  });
  postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);

  const unverified = createUnverifiedUser(harness.client, {
    email: "users-authz-unverified@example.com",
  });
  const plain = createUser(harness.client, { email: "users-authz-plain@example.com" });
  const suspendedAdmin = createSuspendedUser(harness.client, {
    email: "users-authz-suspended-admin@example.com",
    role: "ADMIN",
  });

  fixture = {
    admin,
    adminSession: createAuthSession(harness, admin),
    target,
    targetSession: createAuthSession(harness, target),
    buyer,
    listingId: listing.id,
    offerId: offer.id,
    suspendedAdminSession: createAuthSession(harness, suspendedAdmin),
    nonAdminSessions: [
      { label: "verified KYC-approved buyer", session: createAuthSession(harness, buyer) },
      { label: "verified KYC seller", session: createAuthSession(harness, sellerActor) },
      { label: "unverified user", session: createAuthSession(harness, unverified) },
      { label: "verified user without KYC", session: createAuthSession(harness, plain) },
    ],
  };
});

afterEach(() => {
  harness.cleanup();
});

function key(): string {
  return harness.crypto.randomUuid();
}

function listPath(): string {
  return "/api/v1/admin/users";
}

function detailPath(): string {
  return `/api/v1/admin/users/${fixture.target.id}`;
}

function suspendPath(): string {
  return `/api/v1/admin/users/${fixture.target.id}/suspend`;
}

function unsuspendPath(): string {
  return `/api/v1/admin/users/${fixture.target.id}/unsuspend`;
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  label?: string,
): Promise<ErrorEnvelope> {
  expect(response.status, label).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);
  const body = (await response.json()) as ErrorEnvelope;
  expect(Object.keys(body), label).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message", "request_id"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toEqual(expect.any(String));
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(body.error.details).toEqual({});
  expect(body.error.request_id).toBe(requestId);
  expect(body).not.toHaveProperty("data");
  const serialized = JSON.stringify(body);
  expect(serialized, label).not.toContain(fixture.target.email);
  expect(serialized, label).not.toContain(fixture.target.name);
  expect(serialized, label).not.toContain(TARGET_PASSWORD_HASH);
  expect(serialized, label).not.toContain(fixture.targetSession.sessionToken);
  expect(serialized, label).not.toContain(fixture.targetSession.csrfToken);
  expect(serialized, label).not.toContain(fixture.target.id);
  return body;
}

function stateSnapshot(): Record<string, unknown> {
  const targetRow = harness.client.db
    .select()
    .from(listings)
    .where(eq(listings.id, fixture.listingId))
    .get();
  const offerRow = harness.client.db
    .select()
    .from(offers)
    .where(eq(offers.id, fixture.offerId))
    .get();
  return {
    targetSessions: harness.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, fixture.target.id))
      .all().length,
    listingStatus: targetRow?.status,
    offerStatus: offerRow?.status,
    targetBalances: getWalletBalances(harness.client, fixture.target.id),
    buyerBalances: getWalletBalances(harness.client, fixture.buyer.id),
    ledgerTransactions: countRows(harness.client, "ledger_transactions"),
    ledgerEntries: countRows(harness.client, "ledger_entries"),
    auditLog: countRows(harness.client, "audit_log"),
    notifications: countRows(harness.client, "notifications"),
    outbox: countRows(harness.client, "email_outbox"),
  };
}

function targetStatus(): string | undefined {
  const row = harness.client.sqlite
    .prepare(`SELECT status FROM users WHERE id = ?`)
    .get(fixture.target.id) as { status: string } | undefined;
  return row?.status;
}

describe("admin users authorization", () => {
  it("returns 401 UNAUTHENTICATED to anonymous callers on all four endpoints", async () => {
    const csrf = await fetchCsrf(harness.app);
    const anonCookies = { [CSRF_COOKIE]: csrf.token };

    await expectError(await request(harness.app, listPath()), 401, "UNAUTHENTICATED", "GET list");
    await expectError(
      await request(harness.app, detailPath()),
      401,
      "UNAUTHENTICATED",
      "GET detail",
    );
    await expectError(
      await request(harness.app, suspendPath(), {
        method: "POST",
        cookies: anonCookies,
        csrf: csrf.token,
        headers: { "Idempotency-Key": key() },
        json: { reason: "Tentative anonyme" },
      }),
      401,
      "UNAUTHENTICATED",
      "POST suspend",
    );
    await expectError(
      await request(harness.app, unsuspendPath(), {
        method: "POST",
        cookies: anonCookies,
        csrf: csrf.token,
        headers: { "Idempotency-Key": key() },
      }),
      401,
      "UNAUTHENTICATED",
      "POST unsuspend",
    );

    expect(targetStatus()).toBe("ACTIVE");
  });

  it("returns 403 FORBIDDEN to every authenticated non-admin variant on all four endpoints without leaking user data", async () => {
    for (const { label, session } of fixture.nonAdminSessions) {
      await expectError(
        await request(harness.app, listPath(), { cookies: session.cookies }),
        403,
        "FORBIDDEN",
        `${label} GET list`,
      );
      await expectError(
        await request(harness.app, detailPath(), { cookies: session.cookies }),
        403,
        "FORBIDDEN",
        `${label} GET detail`,
      );
      await expectError(
        await request(harness.app, suspendPath(), {
          method: "POST",
          cookies: session.cookies,
          csrf: session.csrfToken,
          headers: { "Idempotency-Key": key() },
          json: { reason: "Tentative non-admin" },
        }),
        403,
        "FORBIDDEN",
        `${label} POST suspend`,
      );
      await expectError(
        await request(harness.app, unsuspendPath(), {
          method: "POST",
          cookies: session.cookies,
          csrf: session.csrfToken,
          headers: { "Idempotency-Key": key() },
        }),
        403,
        "FORBIDDEN",
        `${label} POST unsuspend`,
      );
    }

    expect(targetStatus()).toBe("ACTIVE");
    expect(stateSnapshot().offerStatus).toBe("PENDING");
  });

  it("returns 401 for a suspended admin caller on all four endpoints and revokes the session", async () => {
    const session = fixture.suspendedAdminSession;

    await expectError(
      await request(harness.app, listPath(), { cookies: session.cookies }),
      401,
      "UNAUTHENTICATED",
      "GET list",
    );
    await expectError(
      await request(harness.app, detailPath(), { cookies: session.cookies }),
      401,
      "UNAUTHENTICATED",
      "GET detail",
    );
    await expectError(
      await request(harness.app, suspendPath(), {
        method: "POST",
        cookies: session.cookies,
        csrf: session.csrfToken,
        headers: { "Idempotency-Key": key() },
        json: { reason: "Administrateur suspendu" },
      }),
      401,
      "UNAUTHENTICATED",
      "POST suspend",
    );
    await expectError(
      await request(harness.app, unsuspendPath(), {
        method: "POST",
        cookies: session.cookies,
        csrf: session.csrfToken,
        headers: { "Idempotency-Key": key() },
      }),
      401,
      "UNAUTHENTICATED",
      "POST unsuspend",
    );

    const revoked = harness.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, harness.crypto.sha256Hex(session.sessionToken)))
      .get();
    expect(revoked).toBeUndefined();
    expect(targetStatus()).toBe("ACTIVE");
  });

  it("allows an admin as a positive control on the GET endpoints", async () => {
    const list = await request(harness.app, listPath(), {
      cookies: fixture.adminSession.cookies,
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.map((item) => item.id)).toContain(fixture.target.id);

    const detail = await request(harness.app, detailPath(), {
      cookies: fixture.adminSession.cookies,
    });
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { data: { user: { id: string } } };
    expect(detailBody.data.user.id).toBe(fixture.target.id);
  });
});

describe("admin users CSRF enforcement", () => {
  it("rejects suspend with a missing CSRF token as 403 CSRF_INVALID with zero state change", async () => {
    const before = stateSnapshot();
    expect(targetStatus()).toBe("ACTIVE");

    await expectError(
      await request(harness.app, suspendPath(), {
        method: "POST",
        cookies: fixture.adminSession.cookies,
        headers: { "Idempotency-Key": key() },
        json: { reason: "Sans jeton CSRF" },
      }),
      403,
      "CSRF_INVALID",
      "suspend without CSRF",
    );

    expect(targetStatus()).toBe("ACTIVE");
    expect(stateSnapshot()).toEqual(before);
  });

  it("rejects suspend with a wrong CSRF token as 403 CSRF_INVALID with zero state change", async () => {
    const before = stateSnapshot();

    await expectError(
      await request(harness.app, suspendPath(), {
        method: "POST",
        cookies: fixture.adminSession.cookies,
        csrf: "wrong-csrf-token-value-1234567890",
        headers: { "Idempotency-Key": key() },
        json: { reason: "Mauvais jeton CSRF" },
      }),
      403,
      "CSRF_INVALID",
      "suspend with wrong CSRF",
    );

    expect(targetStatus()).toBe("ACTIVE");
    expect(stateSnapshot()).toEqual(before);
  });

  it("rejects unsuspend with a missing or wrong CSRF token as 403 CSRF_INVALID with zero state change", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "users-authz-csrf-unsuspend@example.com",
    });
    const suspendedSession = createAuthSession(harness, suspended);
    const path = `/api/v1/admin/users/${suspended.id}/unsuspend`;
    const before = stateSnapshot();
    const sessionCountBefore = harness.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, suspended.id))
      .all().length;
    expect(sessionCountBefore).toBe(1);

    await expectError(
      await request(harness.app, path, {
        method: "POST",
        cookies: fixture.adminSession.cookies,
        headers: { "Idempotency-Key": key() },
      }),
      403,
      "CSRF_INVALID",
      "unsuspend without CSRF",
    );
    await expectError(
      await request(harness.app, path, {
        method: "POST",
        cookies: fixture.adminSession.cookies,
        csrf: "wrong-csrf-token-value-1234567890",
        headers: { "Idempotency-Key": key() },
      }),
      403,
      "CSRF_INVALID",
      "unsuspend with wrong CSRF",
    );

    const row = harness.client.sqlite
      .prepare(`SELECT status FROM users WHERE id = ?`)
      .get(suspended.id) as { status: string };
    expect(row.status).toBe("SUSPENDED");
    expect(
      harness.client.db.select().from(sessions).where(eq(sessions.userId, suspended.id)).all()
        .length,
    ).toBe(sessionCountBefore);
    // The suspended target's own (factory) session row is untouched by the
    // rejected calls, and nothing else in the fixture moved either.
    expect(suspendedSession.sessionToken.length).toBeGreaterThan(0);
    expect(stateSnapshot()).toEqual(before);
  });
});
