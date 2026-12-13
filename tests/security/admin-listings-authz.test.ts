import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  createUnverifiedUser,
  DAY_MS,
  fetchCsrf,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// GET /api/v1/admin/listings authz contract (manager-pinned, docs/API.md §6 + §14):
// - Admin only: anonymous -> 401 UNAUTHENTICATED; authenticated non-admin
//   (verified KYC-approved buyer and unverified user) -> 403 FORBIDDEN, with no
//   listing data leaked in any error body.
// - Admin -> 200 control.
// - Read-only: non-GET (POST/PATCH/DELETE) mirrors the admin-ledger fallback
//   (app.all behind requireAuth + requireAdmin): admin -> 404 NOT_FOUND,
//   anonymous -> 401 UNAUTHENTICATED, non-admin -> 403 FORBIDDEN. Nothing mutates.
//
// Tests use the real app, real services, real temporary SQLite, real sessions/CSRF,
// and the injected clock. No domain, service, or database mock. The seeded listing
// is a factory precondition carrying distinctive markers so leakage is detectable
// in every error body.

const ADMIN_LISTINGS_PATH = "/api/v1/admin/listings";

const MARKER_ID = "admin_listing_authz_marker";
const MARKER_TITLE = "Annonce marqueur admin";

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;
let adminSession: AuthSessionCookies;
let buyerSession: AuthSessionCookies;
let unverifiedSession: AuthSessionCookies;
let seller: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);

  const admin = createAdmin(harness.client, { email: "admin-listings-authz-admin@example.com" });
  const buyer = createKycUser(harness.client, {
    email: "admin-listings-authz-buyer@example.com",
  });
  const unverified = createUnverifiedUser(harness.client, {
    email: "admin-listings-authz-unverified@example.com",
  });
  seller = createKycUser(harness.client, { email: "admin-listings-authz-seller@example.com" });

  createListingRow(harness.client, {
    id: MARKER_ID,
    seller,
    category: "cat_electronique",
    title: MARKER_TITLE,
    status: "ACTIVE",
    expiresAt: harness.clock.now() + 30 * DAY_MS,
    createdAt: 20_000,
  });

  adminSession = createAuthSession(harness, admin);
  buyerSession = createAuthSession(harness, buyer);
  unverifiedSession = createAuthSession(harness, unverified);
});

afterEach(() => {
  harness.cleanup();
});

async function expectError(
  response: Response,
  status: number,
  code: string,
  label?: string,
): Promise<ErrorEnvelope> {
  expect(response.status, label).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId, label).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(Object.keys(body), label).toEqual(["error"]);
  expect(Object.keys(body.error).sort(), label).toEqual([
    "code",
    "details",
    "message",
    "request_id",
  ]);
  expect(body.error.code, label).toBe(code);
  expect(typeof body.error.message, label).toBe("string");
  expect(body.error.message.length, label).toBeGreaterThan(0);
  expect(body.error.details, label).toEqual({});
  expect(body.error.request_id, label).toBe(requestId);
  expect(body, label).not.toHaveProperty("data");
  expect(body, label).not.toHaveProperty("total");

  const serialized = JSON.stringify(body);
  expect(serialized, label).not.toContain('"data"');
  expect(serialized, label).not.toContain('"total"');
  for (const marker of [MARKER_ID, MARKER_TITLE, seller.email]) {
    expect(serialized, label).not.toContain(marker);
  }
  return body;
}

describe("admin listings read authorization", () => {
  it("returns 401 UNAUTHENTICATED to anonymous callers without leaking listings", async () => {
    await expectError(
      await request(harness.app, ADMIN_LISTINGS_PATH),
      401,
      "UNAUTHENTICATED",
      "anon GET /api/v1/admin/listings",
    );
  });

  it("returns 403 FORBIDDEN to a verified buyer and an unverified user without leaking listings", async () => {
    const nonAdmins: ReadonlyArray<readonly [string, AuthSessionCookies]> = [
      ["verified KYC-approved buyer", buyerSession],
      ["unverified user", unverifiedSession],
    ];
    for (const [label, session] of nonAdmins) {
      await expectError(
        await request(harness.app, ADMIN_LISTINGS_PATH, { cookies: session.cookies }),
        403,
        "FORBIDDEN",
        `${label} GET /api/v1/admin/listings`,
      );
    }
  });

  it("allows an admin as a positive control, returning the seeded listing", async () => {
    const response = await request(harness.app, ADMIN_LISTINGS_PATH, {
      cookies: adminSession.cookies,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      data: Array<{ id: string; title: string; status: string; seller: unknown }>;
      page: number;
      limit: number;
      total: number;
    };
    expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(body).toMatchObject({ page: 1, limit: 20, total: 1 });
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: MARKER_ID,
      title: MARKER_TITLE,
      status: "ACTIVE",
      seller: { id: seller.id, name: seller.name },
    });
  });
});

describe("admin listings read-only enforcement", () => {
  it("mirrors the admin-ledger non-GET parity and mutates nothing", async () => {
    const before = countRows(harness.client, "listings");
    expect(before).toBe(1);
    const anonymousCsrf = await fetchCsrf(harness.app);

    for (const method of ["POST", "PATCH", "DELETE"]) {
      await expectError(
        await request(harness.app, ADMIN_LISTINGS_PATH, {
          method,
          cookies: adminSession.cookies,
          csrf: adminSession.csrfToken,
          json: {},
        }),
        404,
        "NOT_FOUND",
        `admin ${method} ${ADMIN_LISTINGS_PATH}`,
      );

      await expectError(
        await request(harness.app, ADMIN_LISTINGS_PATH, {
          method,
          cookies: buyerSession.cookies,
          csrf: buyerSession.csrfToken,
          json: {},
        }),
        403,
        "FORBIDDEN",
        `non-admin ${method} ${ADMIN_LISTINGS_PATH}`,
      );

      await expectError(
        await request(harness.app, ADMIN_LISTINGS_PATH, {
          method,
          cookies: { [CSRF_COOKIE]: anonymousCsrf.token },
          csrf: anonymousCsrf.token,
          json: {},
        }),
        401,
        "UNAUTHENTICATED",
        `anon ${method} ${ADMIN_LISTINGS_PATH}`,
      );
    }

    expect(countRows(harness.client, "listings")).toBe(before);
  });
});
