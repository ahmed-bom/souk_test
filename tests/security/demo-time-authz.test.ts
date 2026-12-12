import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  DEMO_TIME_PATH,
  expectHttpError,
  fetchCsrf,
  HOUR_MS,
  postDemoTime,
  rawDemoTime,
  readDemoClockOffsetMs,
  SESSION_COOKIE,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M7-06 demo time authz contract (manager-pinned; docs/API.md §11,
// docs/TESTING.md §5-6.8):
// - POST /api/v1/admin/demo/time requires an admin session: anonymous ->
//   401 UNAUTHENTICATED, authenticated non-admin -> 403 FORBIDDEN.
// - CSRF is required globally: a missing token -> 403 CSRF_INVALID.
// - A UUID Idempotency-Key is required (endpoint "admin.demo.time"):
//   missing or malformed -> 422 VALIDATION_ERROR.
// - Every rejection leaves the persisted demo clock offset (app_settings
//   demo_clock_offset_ms, read directly) unchanged; the admin positive
//   control proves the endpoint itself works with a valid advance.
//
// Tests use the real Hono app, real services, and real temporary SQLite.
// No mocks; the only test double touched is the rate-limiter reset already
// established in tests/helpers/demo.ts (used indirectly via fetchCsrf flows
// elsewhere, not needed here beyond the global middleware).

let harness: TestHttpApp;
let admin: UserRow;
let adminSession: AuthSessionCookies;
let member: UserRow;
let memberSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  admin = createAdmin(harness.client, { email: "demo-time-authz-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
  member = createKycUser(harness.client, { email: "demo-time-authz-member@example.com" });
  memberSession = createAuthSession(harness, member);
});

afterEach(() => {
  harness.cleanup();
});

const VALID_ADVANCE = { action: "advance", hours: 1 } as const;

function expectOffsetUnchanged(): void {
  expect(readDemoClockOffsetMs(harness.client)).toBe(0);
}

describe("demo time authz", () => {
  it("rejects anonymous requests with 401 UNAUTHENTICATED and leaves the offset unchanged", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await rawDemoTime(harness, {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      idempotencyKey: null,
      json: VALID_ADVANCE,
    });
    await expectHttpError(response, 401, "UNAUTHENTICATED");
    expectOffsetUnchanged();
  });

  it("rejects a non-admin session with 403 FORBIDDEN and leaves the offset unchanged", async () => {
    const response = await postDemoTime(harness, memberSession, VALID_ADVANCE);
    await expectHttpError(response, 403, "FORBIDDEN");
    expectOffsetUnchanged();
  });

  it("rejects an admin request without a CSRF token with 403 CSRF_INVALID, then accepts the same request with one", async () => {
    const rejected = await rawDemoTime(harness, {
      cookies: { [SESSION_COOKIE]: adminSession.sessionToken },
      idempotencyKey: null,
      json: VALID_ADVANCE,
    });
    await expectHttpError(rejected, 403, "CSRF_INVALID");
    expectOffsetUnchanged();

    // Positive anchor: the same admin advance with a valid CSRF token must
    // reach the handler and move the offset by exactly one hour, proving the
    // rejection above came from the CSRF gate and not a dead endpoint.
    const accepted = await postDemoTime(harness, adminSession, VALID_ADVANCE);
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as {
      data: { offset_ms: number };
    };
    expect(body.data.offset_ms).toBe(HOUR_MS);
    expect(readDemoClockOffsetMs(harness.client)).toBe(HOUR_MS);
  });

  it("rejects an admin request without an Idempotency-Key with 422 VALIDATION_ERROR and leaves the offset unchanged", async () => {
    const response = await rawDemoTime(harness, {
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      json: VALID_ADVANCE,
    });
    await expectHttpError(response, 422, "VALIDATION_ERROR");
    expectOffsetUnchanged();
  });

  it("rejects an admin request with a malformed Idempotency-Key with 422 VALIDATION_ERROR and leaves the offset unchanged", async () => {
    const response = await rawDemoTime(harness, {
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      idempotencyKey: "not-a-uuid",
      json: VALID_ADVANCE,
    });
    await expectHttpError(response, 422, "VALIDATION_ERROR");
    expectOffsetUnchanged();
  });

  it("accepts a valid admin advance as the positive control", async () => {
    expectOffsetUnchanged();
    const response = await postDemoTime(harness, adminSession, VALID_ADVANCE);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        now: number;
        offset_ms: number;
        affected: Record<string, number>;
      };
    };
    expect(Object.keys(body)).toEqual(["data"]);
    expect(body.data.now).toBe(harness.clock.realNow() + HOUR_MS);
    expect(body.data.offset_ms).toBe(HOUR_MS);
    expect(body.data.affected).toEqual({
      listings_expired: 0,
      offers_expired: 0,
      orders_auto_cancelled: 0,
      orders_auto_confirmed: 0,
      escrow_released: 0,
    });
    expect(readDemoClockOffsetMs(harness.client)).toBe(HOUR_MS);
    expect(DEMO_TIME_PATH).toBe("/api/v1/admin/demo/time");
  });
});
