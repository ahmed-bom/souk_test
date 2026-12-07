import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listings, offers } from "../../src/db/schema.js";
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
  type ListingRow,
  type OfferRow,
  type RequestOptions,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { postBuyAmSetup, postOfferHold, postWelcomeBonus } from "../helpers/wallet.js";

// M4-05 listing lifecycle security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.6, §1.7, §1.8, §6, §14; docs/TESTING.md §5, §6):
// - Edit, pause, resume, and seller remove are KYC-owner endpoints: anonymous and
//   suspended -> 401, unverified -> 403 EMAIL_NOT_VERIFIED, non-KYC -> 403
//   KYC_REQUIRED, another seller and a non-owner admin -> 403 FORBIDDEN.
// - Admin remove is admin-only: anonymous and suspended -> 401, every non-admin
//   role -> 403 FORBIDDEN.
// - Every mutation requires the session CSRF token; missing, wrong, cross-origin, or
//   another session's token -> 403 CSRF_INVALID with no state change.
// - Every mutation requires a UUID Idempotency-Key; missing or malformed -> 422
//   VALIDATION_ERROR with no state change.
// - Stored XSS payloads in editable text round-trip as JSON strings.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. No domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type MutationOptions = {
  body?: unknown;
  key?: string | null;
  csrf?: string | null;
  origin?: string;
  cookies?: Record<string, string | undefined>;
};

type MutationCase = {
  label: string;
  target: ListingRow;
  call: (options: MutationOptions) => Promise<Response>;
};

let harness: TestHttpApp;
let owner: UserRow;
let ownerSession: AuthSessionCookies;
let other: UserRow;
let otherSession: AuthSessionCookies;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let sequence = 0;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  owner = createKycUser(harness.client, { email: "lifecycle-authz-owner@example.com" });
  ownerSession = createAuthSession(harness, owner);
  postWelcomeBonus(harness.client, owner.id, 100_000);
  postBuyAmSetup(harness.client, owner.id, 50_000);
  other = createKycUser(harness.client, { email: "lifecycle-authz-other@example.com" });
  otherSession = createAuthSession(harness, other);
  admin = createAdmin(harness.client, { email: "lifecycle-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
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
  return createListingRow(harness.client, {
    seller: owner,
    category: "cat_electronique",
    ...overrides,
  });
}

function addListingFor(sellerRow: UserRow): ListingRow {
  return createListingRow(harness.client, {
    seller: sellerRow,
    category: "cat_electronique",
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

function createFundedBuyer(): UserRow {
  const buyer = createKycUser(harness.client, {
    email: `${nextId("lifecycle-authz-buyer")}@example.com`,
  });
  postWelcomeBonus(harness.client, buyer.id, 100_000);
  postBuyAmSetup(harness.client, buyer.id, 50_000);
  return buyer;
}

function createHeldOffer(listing: ListingRow): { buyer: UserRow; offer: OfferRow } {
  const buyer = createFundedBuyer();
  const offer = createOffer(harness.client, { listing, buyer });
  postOfferHold(harness.client, buyer.id, offer.amountAm + offer.shippingAm);
  return { buyer, offer };
}

function allUserBalances(): Array<{ owner_id: string; kind: string; total: number }> {
  return harness.client.sqlite
    .prepare(
      `SELECT a.owner_id AS owner_id, a.kind AS kind, COALESCE(SUM(e.amount), 0) AS total
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
       WHERE a.owner_type = 'USER'
       GROUP BY a.id
       ORDER BY a.owner_id, a.kind`,
    )
    .all() as Array<{ owner_id: string; kind: string; total: number }>;
}

function snapshot(listingId: string) {
  return {
    listing: readListing(listingId),
    offers: readOffers(listingId),
    ledger: countRows(harness.client, "ledger_transactions"),
    audit: countRows(harness.client, "audit_log"),
    idempotency: countRows(harness.client, "idempotency_keys"),
    balances: allUserBalances(),
  };
}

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

function editCall(target: ListingRow, auth: AuthSessionCookies | null) {
  return (options: MutationOptions) =>
    mutate("PATCH", `/api/v1/listings/${target.id}`, auth, {
      ...options,
      body: { ask_am: 45_000 },
    });
}

function pauseCall(target: ListingRow, auth: AuthSessionCookies | null) {
  return (options: MutationOptions) =>
    mutate("POST", `/api/v1/listings/${target.id}/pause`, auth, options);
}

function resumeCall(target: ListingRow, auth: AuthSessionCookies | null) {
  return (options: MutationOptions) =>
    mutate("POST", `/api/v1/listings/${target.id}/resume`, auth, options);
}

function removeCall(target: ListingRow, auth: AuthSessionCookies | null) {
  return (options: MutationOptions) =>
    mutate("DELETE", `/api/v1/listings/${target.id}`, auth, options);
}

function adminRemoveCall(target: ListingRow, auth: AuthSessionCookies | null) {
  return (options: MutationOptions) =>
    mutate("POST", `/api/v1/admin/listings/${target.id}/remove`, auth, {
      ...options,
      body: { reason: "Retrait administratif" },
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

async function anonymousCall(): Promise<{ cookies: Record<string, string>; csrf: string }> {
  const csrf = await fetchCsrf(harness.app);
  return { cookies: { [CSRF_COOKIE]: csrf.token }, csrf: csrf.token };
}

type ActorCase = {
  label: string;
  auth: AuthSessionCookies | null;
  options: MutationOptions;
  status: number;
  code: string;
};

function actorCases(configured: {
  suspended: AuthSessionCookies;
  unverified: AuthSessionCookies;
  noKyc: AuthSessionCookies;
  adminWithKyc: AuthSessionCookies;
  anonymous: { cookies: Record<string, string>; csrf: string };
}): ActorCase[] {
  return [
    {
      label: "anonymous",
      auth: null,
      options: { cookies: configured.anonymous.cookies, csrf: configured.anonymous.csrf },
      status: 401,
      code: "UNAUTHENTICATED",
    },
    {
      label: "suspended",
      auth: configured.suspended,
      options: {},
      status: 401,
      code: "UNAUTHENTICATED",
    },
    {
      label: "unverified",
      auth: configured.unverified,
      options: {},
      status: 403,
      code: "EMAIL_NOT_VERIFIED",
    },
    {
      label: "non-KYC",
      auth: configured.noKyc,
      options: {},
      status: 403,
      code: "KYC_REQUIRED",
    },
    {
      label: "another seller",
      auth: otherSession,
      options: {},
      status: 403,
      code: "FORBIDDEN",
    },
    {
      label: "non-owner admin with KYC",
      auth: configured.adminWithKyc,
      options: {},
      status: 403,
      code: "FORBIDDEN",
    },
  ];
}

function buildActorFixtures(): {
  suspended: AuthSessionCookies;
  unverified: AuthSessionCookies;
  noKyc: AuthSessionCookies;
  adminWithKyc: AuthSessionCookies;
  anonymous: Promise<{ cookies: Record<string, string>; csrf: string }>;
} {
  const suspended = createSuspendedUser(harness.client, {
    email: "lifecycle-authz-suspended@example.com",
  });
  const unverified = createUnverifiedUser(harness.client, {
    email: "lifecycle-authz-unverified@example.com",
  });
  const noKyc = createUser(harness.client, {
    email: "lifecycle-authz-no-kyc@example.com",
    emailVerifiedAt: harness.clock.now(),
    kycStatus: "PENDING",
  });
  const adminWithKyc = createKycUser(harness.client, {
    email: "lifecycle-authz-admin-kyc@example.com",
    role: "ADMIN",
  });
  return {
    suspended: createAuthSession(harness, suspended),
    unverified: createAuthSession(harness, unverified),
    noKyc: createAuthSession(harness, noKyc),
    adminWithKyc: createAuthSession(harness, adminWithKyc),
    anonymous: anonymousCall(),
  };
}

async function exerciseActorMatrix(
  listing: ListingRow,
  makeCall: (target: ListingRow, auth: AuthSessionCookies | null) => MutationCase["call"],
): Promise<void> {
  const fixtures = buildActorFixtures();
  const anonymous = await fixtures.anonymous;
  const cases = actorCases({ ...fixtures, anonymous });
  const before = snapshot(listing.id);

  for (const actor of cases) {
    const response = await makeCall(listing, actor.auth)(actor.options);
    expect(response.status, actor.label).toBe(actor.status);
    await expectError(response, actor.status, actor.code);
    expect(snapshot(listing.id), actor.label).toEqual(before);
  }
}

describe("listing edit authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, another seller, and non-owner admin", async () => {
    const listing = addListing();
    await exerciseActorMatrix(listing, editCall);
  });
});

describe("listing pause authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, another seller, and non-owner admin", async () => {
    const listing = addListing();
    await exerciseActorMatrix(listing, pauseCall);
  });
});

describe("listing resume authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, another seller, and non-owner admin", async () => {
    const listing = addListing({ status: "PAUSED" });
    await exerciseActorMatrix(listing, resumeCall);
  });
});

describe("listing seller-remove authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, another seller, and non-owner admin", async () => {
    const listing = addListing();
    createHeldOffer(listing);
    await exerciseActorMatrix(listing, removeCall);
  });
});

describe("admin listing remove authorization matrix", () => {
  it("denies anonymous, suspended, and every non-admin role", async () => {
    const listing = addListing();
    createHeldOffer(listing);
    const suspended = createSuspendedUser(harness.client, {
      email: "lifecycle-admin-remove-suspended@example.com",
    });
    const unverified = createUnverifiedUser(harness.client, {
      email: "lifecycle-admin-remove-unverified@example.com",
    });
    const plainUser = createKycUser(harness.client, {
      email: "lifecycle-admin-remove-user@example.com",
    });
    const anonymous = await anonymousCall();
    const cases: ActorCase[] = [
      {
        label: "anonymous",
        auth: null,
        options: { cookies: anonymous.cookies, csrf: anonymous.csrf },
        status: 401,
        code: "UNAUTHENTICATED",
      },
      {
        label: "suspended",
        auth: createAuthSession(harness, suspended),
        options: {},
        status: 401,
        code: "UNAUTHENTICATED",
      },
      {
        label: "unverified non-admin",
        auth: createAuthSession(harness, unverified),
        options: {},
        status: 403,
        code: "FORBIDDEN",
      },
      {
        label: "verified non-admin",
        auth: createAuthSession(harness, plainUser),
        options: {},
        status: 403,
        code: "FORBIDDEN",
      },
      {
        label: "listing owner",
        auth: ownerSession,
        options: {},
        status: 403,
        code: "FORBIDDEN",
      },
    ];
    const before = snapshot(listing.id);

    for (const actor of cases) {
      const response = await adminRemoveCall(listing, actor.auth)(actor.options);
      expect(response.status, actor.label).toBe(actor.status);
      await expectError(response, actor.status, actor.code);
      expect(snapshot(listing.id), actor.label).toEqual(before);
    }
  });
});

describe("cross-seller IDOR", () => {
  it("does not edit, pause, or remove another seller's listing and charges nobody", async () => {
    const listing = addListing();
    createHeldOffer(listing);
    const before = snapshot(listing.id);
    const ownerBefore = harness.client.sqlite
      .prepare(
        `SELECT COALESCE(SUM(e.amount), 0) AS total
         FROM ledger_accounts a
         LEFT JOIN ledger_entries e ON e.account_id = a.id
         WHERE a.owner_type = 'USER' AND a.owner_id = ? AND a.kind = 'USER_AM_AVAILABLE'`,
      )
      .get(owner.id) as { total: number };

    await expectError(
      await mutate("PATCH", `/api/v1/listings/${listing.id}`, otherSession, {
        body: { ask_am: 45_000 },
      }),
      403,
      "FORBIDDEN",
    );
    await expectError(
      await mutate("POST", `/api/v1/listings/${listing.id}/pause`, otherSession),
      403,
      "FORBIDDEN",
    );
    await expectError(
      await mutate("DELETE", `/api/v1/listings/${listing.id}`, otherSession),
      403,
      "FORBIDDEN",
    );

    expect(snapshot(listing.id)).toEqual(before);
    const ownerAfter = harness.client.sqlite
      .prepare(
        `SELECT COALESCE(SUM(e.amount), 0) AS total
         FROM ledger_accounts a
         LEFT JOIN ledger_entries e ON e.account_id = a.id
         WHERE a.owner_type = 'USER' AND a.owner_id = ? AND a.kind = 'USER_AM_AVAILABLE'`,
      )
      .get(owner.id) as { total: number };
    expect(ownerAfter.total).toBe(ownerBefore.total);

    const allowed = await mutate("POST", `/api/v1/listings/${listing.id}/pause`, ownerSession);
    expect(allowed.status).toBe(200);
    expect(readListing(listing.id)?.status).toBe("PAUSED");
  });

  it("does not let a seller use the admin removal route on any listing", async () => {
    const listing = addListingFor(other);
    const before = snapshot(listing.id);

    await expectError(await adminRemoveCall(listing, ownerSession)({}), 403, "FORBIDDEN");

    expect(snapshot(listing.id)).toEqual(before);
  });
});

describe("lifecycle CSRF enforcement", () => {
  it("rejects missing, wrong, cross-origin, and another-session CSRF on every mutation", async () => {
    const editTarget = addListing();
    const pauseTarget = addListing();
    const resumeTarget = addListing({ status: "PAUSED" });
    const removeTarget = addListing();
    const adminTarget = addListing();
    createHeldOffer(removeTarget);

    const cases: MutationCase[] = [
      { label: "edit", target: editTarget, call: editCall(editTarget, ownerSession) },
      { label: "pause", target: pauseTarget, call: pauseCall(pauseTarget, ownerSession) },
      { label: "resume", target: resumeTarget, call: resumeCall(resumeTarget, ownerSession) },
      {
        label: "seller remove",
        target: removeTarget,
        call: removeCall(removeTarget, ownerSession),
      },
      {
        label: "admin remove",
        target: adminTarget,
        call: adminRemoveCall(adminTarget, adminSession),
      },
    ];

    const modes: ReadonlyArray<{ label: string; options: MutationOptions }> = [
      { label: "missing", options: { csrf: null } },
      { label: "wrong", options: { csrf: "wrong-csrf-token" } },
      { label: "cross-origin", options: { origin: "http://evil.example" } },
      { label: "another session token", options: { csrf: otherSession.csrfToken } },
    ];

    // A route that did not exist would also answer 403 to a bad CSRF token because the
    // CSRF middleware runs before routing. Prove each mutation route is mounted by
    // sending the same call anonymously with a valid CSRF token: a mounted route answers
    // 401 from its auth guard, a missing route answers 404.
    for (const mutation of cases) {
      const anonymous = await anonymousCall();
      const response = await mutation.call({
        cookies: anonymous.cookies,
        csrf: anonymous.csrf,
      });
      expect(response.status, `${mutation.label} route`).toBe(401);
      await expectError(response, 401, "UNAUTHENTICATED");
    }

    for (const mutation of cases) {
      for (const mode of modes) {
        const before = snapshot(mutation.target.id);
        const response = await mutation.call(mode.options);
        expect(response.status, `${mutation.label} ${mode.label}`).toBe(403);
        await expectError(response, 403, "CSRF_INVALID");
        expect(snapshot(mutation.target.id), `${mutation.label} ${mode.label}`).toEqual(before);
      }
    }
  });
});

describe("lifecycle idempotency key enforcement", () => {
  it("rejects missing and malformed keys on every mutation with no state change", async () => {
    const editTarget = addListing();
    const pauseTarget = addListing();
    const resumeTarget = addListing({ status: "PAUSED" });
    const removeTarget = addListing();
    const adminTarget = addListing();
    createHeldOffer(removeTarget);

    const cases: MutationCase[] = [
      { label: "edit", target: editTarget, call: editCall(editTarget, ownerSession) },
      { label: "pause", target: pauseTarget, call: pauseCall(pauseTarget, ownerSession) },
      { label: "resume", target: resumeTarget, call: resumeCall(resumeTarget, ownerSession) },
      {
        label: "seller remove",
        target: removeTarget,
        call: removeCall(removeTarget, ownerSession),
      },
      {
        label: "admin remove",
        target: adminTarget,
        call: adminRemoveCall(adminTarget, adminSession),
      },
    ];

    for (const mutation of cases) {
      for (const [label, key] of [
        ["missing", null],
        ["malformed", "not-a-uuid"],
      ] as const) {
        const before = snapshot(mutation.target.id);
        const response = await mutation.call({ key });
        expect(response.status, `${mutation.label} ${label}`).toBe(422);
        await expectError(response, 422, "VALIDATION_ERROR");
        expect(snapshot(mutation.target.id), `${mutation.label} ${label}`).toEqual(before);
      }
    }
  });
});

describe("lifecycle stored XSS", () => {
  it("round-trips editable text payloads as JSON without server errors", async () => {
    const listing = addListing();
    const title = '<script>alert("titre modifié")</script>';
    const description =
      '<img src=x onerror=alert("description modifiée")> Description suffisamment longue pour être valide.';

    const response = await mutate("PATCH", `/api/v1/listings/${listing.id}`, ownerSession, {
      body: { title, description },
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as {
      data: { listing: { id: string; title: string; description: string } };
    };
    expect(created.data.listing.title).toBe(title);
    expect(created.data.listing.description).toBe(description);

    const detailResponse = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(detailResponse.status).toBe(200);
    expect(detailResponse.headers.get("content-type")).toContain("application/json");
    const detail = (await detailResponse.json()) as {
      data: { title: string; description: string };
    };
    expect(detail.data.title).toBe(title);
    expect(detail.data.description).toBe(description);
  });
});
