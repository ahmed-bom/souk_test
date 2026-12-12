import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { users } from "../../src/db/schema.js";
import {
  ADMIN_DEMO_RESET_PATH,
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  DEMO_RESET_PATHS,
  expectHttpError,
  fetchCsrf,
  rawDemoReset,
  SESSION_COOKIE,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M7-05 demo reset authz contract (manager-pinned; docs/API.md §11-12,
// docs/TESTING.md §5-6.8):
// - POST /api/v1/admin/demo/reset and POST /api/v1/demo/reset require an
//   admin session: anonymous -> 401 UNAUTHENTICATED, non-admin -> 403
//   FORBIDDEN.
// - CSRF is required: a missing token -> 403 CSRF_INVALID.
// - A UUID Idempotency-Key is required: missing or malformed -> 422
//   VALIDATION_ERROR (the standard middleware row is wiped by a successful
//   reset, so no stored-response replay is pinned here).
// - Every rejection leaves the database untouched: the marker users survive.
// - The DEMO_MODE=false guard (404 DEMO_DISABLED, DB untouched, seeded
//   accounts absent) is pinned in tests/integration/demo-reset.test.ts.
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// factory sessions/CSRF, and the injected clock. No mocks.

let harness: TestHttpApp;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let member: UserRow;
let memberSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  admin = createAdmin(harness.client, { email: "demo-reset-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
  member = createKycUser(harness.client, { email: "demo-reset-member@example.com" });
  memberSession = createAuthSession(harness, member);
});

afterEach(() => {
  harness.cleanup();
});

function expectMarkerSurvives(): void {
  expect(countRows(harness.client, "users")).toBe(2);
  const marker = harness.client.db.select().from(users).where(eq(users.email, member.email)).get();
  expect(marker?.id).toBe(member.id);
}

describe("demo reset authz", () => {
  it("rejects anonymous requests on both endpoints with 401 and leaves the marker user in place", async () => {
    const csrf = await fetchCsrf(harness.app);
    for (const path of DEMO_RESET_PATHS) {
      const response = await rawDemoReset(harness, path, {
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
        idempotencyKey: null,
      });
      await expectHttpError(response, 401, "UNAUTHENTICATED");
    }
    expectMarkerSurvives();
  });

  it("rejects a non-admin session on both endpoints with 403 FORBIDDEN and leaves the marker user in place", async () => {
    for (const path of DEMO_RESET_PATHS) {
      const response = await rawDemoReset(harness, path, {
        cookies: memberSession.cookies,
        csrf: memberSession.csrfToken,
        idempotencyKey: null,
      });
      await expectHttpError(response, 403, "FORBIDDEN");
    }
    expectMarkerSurvives();
  });

  it("rejects an admin request without a CSRF token with 403 CSRF_INVALID, leaves the marker in place, and accepts the same request with a valid token", async () => {
    for (const path of DEMO_RESET_PATHS) {
      const response = await rawDemoReset(harness, path, {
        cookies: { [SESSION_COOKIE]: adminSession.sessionToken },
        idempotencyKey: null,
      });
      await expectHttpError(response, 403, "CSRF_INVALID");
    }
    expectMarkerSurvives();

    // The global CSRF middleware already rejects missing tokens before
    // routing, so anchor this test with a valid-token request: it must reach
    // the handler and succeed (200 with the exact seeded counts), proving the
    // endpoint itself — not just the middleware — is under test.
    const accepted = await rawDemoReset(harness, ADMIN_DEMO_RESET_PATH, {
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      idempotencyKey: null,
    });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()) as unknown).toEqual({
      data: { users: 9, listings: 20, offers: 16, orders: 7 },
    });
  });

  it("rejects an admin request without an Idempotency-Key with 422 VALIDATION_ERROR and leaves the marker user in place", async () => {
    for (const path of DEMO_RESET_PATHS) {
      const response = await rawDemoReset(harness, path, {
        cookies: adminSession.cookies,
        csrf: adminSession.csrfToken,
      });
      await expectHttpError(response, 422, "VALIDATION_ERROR");
    }
    expectMarkerSurvives();
  });

  it("rejects an admin request with a malformed Idempotency-Key with 422 VALIDATION_ERROR and leaves the marker user in place", async () => {
    for (const path of DEMO_RESET_PATHS) {
      const response = await rawDemoReset(harness, path, {
        cookies: adminSession.cookies,
        csrf: adminSession.csrfToken,
        idempotencyKey: "not-a-uuid",
      });
      await expectHttpError(response, 422, "VALIDATION_ERROR");
    }
    expectMarkerSurvives();
  });
});
