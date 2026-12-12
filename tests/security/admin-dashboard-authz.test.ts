import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessions } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing,
  createSuspendedUser,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  request,
  type TestHttpApp,
  UUID_RE,
} from "../helpers/index.js";

// M7-02 admin-dashboard authz contract (manager-pinned, docs/API.md §11):
// - Anonymous -> 401 UNAUTHENTICATED with the standard error envelope.
// - Authenticated non-admin (verified or not, KYC-approved or not, buyer or
//   seller) -> 403 FORBIDDEN, with no stats leaked in the body.
// - Admin -> 200 (positive control) with the exact dashboard shape.
// - A suspended admin's session is revoked on load, so the request is 401.
//
// Tests use the real app, real services, real temporary SQLite, real ledger,
// real sessions/CSRF, and a controlled clock. No domain, service, or database
// mock.

const DASHBOARD_PATH = "/api/v1/admin/dashboard";

const DASHBOARD_KEYS = [
  "active_listings",
  "fees_am",
  "gmv_am",
  "offers",
  "open_disputes",
  "orders",
  "pending_kyc",
  "sellers",
  "users",
];

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type Fixture = {
  adminSession: AuthSessionCookies;
  suspendedAdminSession: AuthSessionCookies;
  nonAdminSessions: Array<{ label: string; session: AuthSessionCookies }>;
};

let harness: TestHttpApp;
let fixture: Fixture;

beforeEach(() => {
  harness = createTestHttpApp();
  const now = harness.clock.now();

  const admin = createAdmin(harness.client, { email: "dashboard-authz-admin@example.com" });
  const kycBuyer = createKycUser(harness.client, {
    email: "dashboard-authz-kyc-buyer@example.com",
  });
  const unverified = createUnverifiedUser(harness.client, {
    email: "dashboard-authz-unverified@example.com",
  });
  const plainUser = createUser(harness.client, { email: "dashboard-authz-plain@example.com" });
  const seller = createUser(harness.client, { email: "dashboard-authz-seller@example.com" });
  createListing(harness.client, { seller, now });
  const suspendedAdmin = createSuspendedUser(harness.client, {
    email: "dashboard-authz-suspended-admin@example.com",
    role: "ADMIN",
  });

  fixture = {
    adminSession: createAuthSession(harness, admin),
    suspendedAdminSession: createAuthSession(harness, suspendedAdmin),
    nonAdminSessions: [
      { label: "verified KYC-approved buyer", session: createAuthSession(harness, kycBuyer) },
      { label: "unverified user", session: createAuthSession(harness, unverified) },
      { label: "verified user without KYC", session: createAuthSession(harness, plainUser) },
      { label: "seller with a listing", session: createAuthSession(harness, seller) },
    ],
  };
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
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message", "request_id"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toEqual(expect.any(String));
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(body.error.details).toEqual({});
  expect(body.error.request_id).toBe(requestId);
  expect(body).not.toHaveProperty("data");
  const serialized = JSON.stringify(body);
  for (const key of DASHBOARD_KEYS) {
    expect(serialized).not.toContain(key);
  }
  return body;
}

describe("admin dashboard authorization", () => {
  it("returns 401 UNAUTHENTICATED to anonymous callers", async () => {
    await expectError(await request(harness.app, DASHBOARD_PATH), 401, "UNAUTHENTICATED");
  });

  it("returns 403 FORBIDDEN to every authenticated non-admin variant without leaking stats", async () => {
    for (const { label, session } of fixture.nonAdminSessions) {
      await expectError(
        await request(harness.app, DASHBOARD_PATH, { cookies: session.cookies }),
        403,
        "FORBIDDEN",
        label,
      );
    }
  });

  it("returns 401 for a suspended admin after revoking the session", async () => {
    await expectError(
      await request(harness.app, DASHBOARD_PATH, {
        cookies: fixture.suspendedAdminSession.cookies,
      }),
      401,
      "UNAUTHENTICATED",
    );
    const revoked = harness.client.db
      .select()
      .from(sessions)
      .where(
        eq(
          sessions.tokenHash,
          harness.crypto.sha256Hex(fixture.suspendedAdminSession.sessionToken),
        ),
      )
      .get();
    expect(revoked).toBeUndefined();
  });

  it("allows an admin as a positive control with the exact dashboard shape", async () => {
    const response = await request(harness.app, DASHBOARD_PATH, {
      cookies: fixture.adminSession.cookies,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(["data"]);
    expect(Object.keys(body.data).sort()).toEqual(DASHBOARD_KEYS);
    for (const value of Object.values(body.data)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });
});
