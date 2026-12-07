import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessions } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createSuspendedUser,
  createTestHttpApp,
  fetchCsrf,
  request,
  type TestHttpApp,
  UUID_RE,
} from "../helpers/index.js";
import { postWelcomeBonus } from "../helpers/wallet.js";

// M3-06 admin-ledger authz contract:
// - Anonymous -> 401 UNAUTHENTICATED on all three GET routes.
// - Non-admin buyer/seller -> 403 FORBIDDEN.
// - A suspended session is revoked by PLAN §10.2, so the next request is 401.
// - Admin -> 200 (no KYC approval is required for the admin ledger).
// - The ledger is read-only: admin POST/PATCH/DELETE -> 404 NOT_FOUND; non-admin
//   and anonymous mutations are rejected by the admin guard (401/403) and change nothing.
//
// Tests use the real app, real services, real temporary SQLite, real ledger, real
// sessions/CSRF, and a controlled clock. No domain, service, or database mock.

const VALID_PASSWORD = "Secret123";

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
  buyerSession: AuthSessionCookies;
  suspendedSession: AuthSessionCookies;
  transactionId: string;
  detailPath: string;
};

let harness: TestHttpApp;
let fixture: Fixture;

beforeEach(() => {
  harness = createTestHttpApp();

  const admin = createAdmin(harness.client, { email: "ledger-authz-admin@example.com" });
  const buyer = createKycUser(harness.client, { email: "ledger-authz-buyer@example.com" });
  const suspended = createSuspendedUser(harness.client, {
    email: "ledger-authz-suspended@example.com",
    passwordHash: harness.crypto.hashPassword(VALID_PASSWORD),
  });
  const owner = createKycUser(harness.client, { email: "ledger-authz-owner@example.com" });
  const transactionId = postWelcomeBonus(harness.client, owner.id, 100_000);

  fixture = {
    adminSession: createAuthSession(harness, admin),
    buyerSession: createAuthSession(harness, buyer),
    suspendedSession: createAuthSession(harness, suspended),
    transactionId,
    detailPath: `/api/v1/admin/ledger/transactions/${transactionId}`,
  };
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
  return body;
}

function ledgerCounts(): { accounts: number; transactions: number; entries: number } {
  return {
    accounts: countRows(harness.client, "ledger_accounts"),
    transactions: countRows(harness.client, "ledger_transactions"),
    entries: countRows(harness.client, "ledger_entries"),
  };
}

function readPaths(): string[] {
  return ["/api/v1/admin/ledger/accounts", "/api/v1/admin/ledger/transactions", fixture.detailPath];
}

describe("admin ledger read authorization", () => {
  it("returns 401 to anonymous callers", async () => {
    for (const path of readPaths()) {
      await expectError(await request(harness.app, path), 401, "UNAUTHENTICATED");
    }
  });

  it("returns 403 to an authenticated non-admin", async () => {
    for (const path of readPaths()) {
      await expectError(
        await request(harness.app, path, { cookies: fixture.buyerSession.cookies }),
        403,
        "FORBIDDEN",
      );
    }
  });

  it("returns 401 for a suspended account after revoking its session", async () => {
    await expectError(
      await request(harness.app, "/api/v1/admin/ledger/accounts", {
        cookies: fixture.suspendedSession.cookies,
      }),
      401,
      "UNAUTHENTICATED",
    );
    const revoked = harness.client.db
      .select()
      .from(sessions)
      .where(
        eq(sessions.tokenHash, harness.crypto.sha256Hex(fixture.suspendedSession.sessionToken)),
      )
      .get();
    expect(revoked).toBeUndefined();
    expect(countRows(harness.client, "sessions")).toBe(2); // admin + buyer sessions remain
  });

  it("allows an admin without requiring KYC approval", async () => {
    for (const path of readPaths()) {
      const response = await request(harness.app, path, {
        cookies: fixture.adminSession.cookies,
      });
      expect(response.status, path).toBe(200);
    }
  });
});

describe("admin ledger read-only enforcement", () => {
  it("returns 404 for admin mutations and rejects non-admin/anonymous mutations", async () => {
    const before = ledgerCounts();
    const paths = readPaths();
    const anonymousCsrf = await fetchCsrf(harness.app);

    for (const path of paths) {
      for (const method of ["POST", "PATCH", "DELETE"]) {
        await expectError(
          await request(harness.app, path, {
            method,
            cookies: fixture.adminSession.cookies,
            csrf: fixture.adminSession.csrfToken,
            json: {},
          }),
          404,
          "NOT_FOUND",
        );

        await expectError(
          await request(harness.app, path, {
            method,
            cookies: fixture.buyerSession.cookies,
            csrf: fixture.buyerSession.csrfToken,
            json: {},
          }),
          403,
          "FORBIDDEN",
        );

        await expectError(
          await request(harness.app, path, {
            method,
            cookies: { [CSRF_COOKIE]: anonymousCsrf.token },
            csrf: anonymousCsrf.token,
            json: {},
          }),
          401,
          "UNAUTHENTICATED",
        );
      }
    }

    expect(ledgerCounts()).toEqual(before);
  });
});
