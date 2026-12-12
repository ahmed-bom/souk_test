import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, sessions } from "../../src/db/schema.js";
import {
  CSRF_COOKIE,
  CSRF_TOKEN_RE,
  countRows,
  createTestHttpApp,
  DEMO_LOGIN_ACCOUNTS,
  DEMO_PASSWORD,
  type DemoLoginBody,
  demoLoginResponse,
  expectHttpError,
  fetchCsrf,
  findSetCookie,
  loginAsDemoUser,
  loginResponse,
  rawDemoLogin,
  request,
  requireSetCookie,
  SESSION_COOKIE,
  SESSION_TOKEN_RE,
  seedDemoDataset,
  type TestHttpApp,
  userByEmail,
} from "../helpers/index.js";

// M7-07 one-click demo login contract (manager-pinned; PLAN.md §10.10 + D-21,
// docs/API.md §12):
// - POST /api/v1/demo/login/:accountKey is Anon + DEMO_MODE=true only. The
//   demoMode guard runs before key validity: DEMO_MODE=false -> 404
//   DEMO_DISABLED for valid and unknown keys alike, no session created.
//   CSRF is required (global middleware) and the LOGIN rate limit applies
//   (5/min per IP is binding for body-less calls; the per-email rule skips
//   with no email in the body). No Idempotency-Key, no body required.
// - Fixed exact-lowercase key map: admin/amina/youssef/salma/karim/fatima/
//   mehdi/nadia -> the eight seeded @souk.ma accounts. Unknown keys (incl.
//   "hamza", "Karim", "KARIM", "") and known keys whose user is absent from
//   the DB -> 404 NOT_FOUND, no cookie.
// - Success is 200 { data: <toApiUser shape> } with souk_session (HttpOnly,
//   same flags as normal login) and a refreshed csrf cookie; only the hashed
//   token is stored. A presented valid session is deleted (rotation).
// - Suspended target -> 403 ACCOUNT_SUSPENDED, no session.
// - Each success writes exactly one DEMO_LOGIN audit row (actor = target,
//   entity USER/<target>, metadata {account_key}, ip null); failures none.
// - The 6th demo login within a minute from one IP -> 429 RATE_LIMITED with
//   Retry-After >= 1.
//
// Tests use the real Hono app, real services, a real temporary SQLite
// database seeded through the real reset endpoint, and the injected/frozen
// clock. The only test double touched is the rate-limiter reset allowed by
// docs/TESTING.md. Negative cases that would coincide with the generic 404
// of a missing route (unknown key, unseeded user, CSRF) carry a positive
// control in the same test so they cannot pass with the feature removed.
// The shared seeded harness backs the read-mostly cases; disabled-mode,
// unseeded, and suspended cases run on isolated harnesses (suspension is
// destructive), and every assertion on shared session/audit counts is
// relative so no test depends on execution order.

type MeBody = {
  data: {
    id: string;
    name: string;
    email: string;
    role: string;
    status: string;
    email_verified: boolean;
    kyc_status: string;
  };
};

type AuditRow = typeof auditLog.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;

let harness: TestHttpApp;

beforeAll(async () => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  await seedDemoDataset(harness);
}, 60_000);

afterAll(() => {
  harness.cleanup();
});

async function withHarness<T>(
  env: Record<string, string | undefined>,
  fn: (h: TestHttpApp) => Promise<T>,
): Promise<T> {
  const h = createTestHttpApp({ env });
  try {
    return await fn(h);
  } finally {
    h.cleanup();
  }
}

function demoLoginAuditRows(h: TestHttpApp = harness): AuditRow[] {
  return h.client.db.select().from(auditLog).where(eq(auditLog.action, "DEMO_LOGIN")).all();
}

function sessionRowForToken(h: TestHttpApp, rawToken: string): SessionRow | undefined {
  const hash = createHash("sha256").update(rawToken).digest("hex");
  return h.client.db.select().from(sessions).where(eq(sessions.tokenHash, hash)).get();
}

function expectNoSessionCookie(response: Response): void {
  expect(findSetCookie(response, SESSION_COOKIE)).toBeUndefined();
}

async function getMe(h: TestHttpApp, sessionToken: string): Promise<Response> {
  return request(h.app, "/api/v1/me", { cookies: { [SESSION_COOKIE]: sessionToken } });
}

describe("POST /api/v1/demo/login/:accountKey on the seeded dataset", () => {
  it.each(Object.entries(DEMO_LOGIN_ACCOUNTS))(
    "one-click logs in key %s as %s with the exact user shape, cookies, hashed session, and working /me",
    async (accountKey, email) => {
      const expected = userByEmail(harness.client, email);
      const sessionsBefore = countRows(harness.client, "sessions");

      const response = await demoLoginResponse(harness, accountKey);
      expect(response.status).toBe(200);
      const body = (await response.json()) as DemoLoginBody;
      expect(Object.keys(body)).toEqual(["data"]);
      expect(Object.keys(body.data).sort()).toEqual([
        "email",
        "email_verified",
        "id",
        "kyc_status",
        "name",
        "role",
        "status",
      ]);
      expect(body.data).toEqual({
        id: expected.id,
        name: expected.name,
        email,
        role: accountKey === "admin" ? "admin" : "user",
        status: "active",
        email_verified: true,
        kyc_status: "approved",
      });

      const sessionCookie = requireSetCookie(response, SESSION_COOKIE, `demo login ${accountKey}`);
      expect(sessionCookie.value).toMatch(SESSION_TOKEN_RE);
      expect(sessionCookie.attributes.has("httponly")).toBe(true);
      expect(sessionCookie.attributes.get("samesite")).toBe("Lax");
      expect(sessionCookie.attributes.get("path")).toBe("/");

      const csrfCookie = requireSetCookie(response, CSRF_COOKIE, `demo login ${accountKey}`);
      expect(csrfCookie.value).toMatch(CSRF_TOKEN_RE);

      expect(countRows(harness.client, "sessions")).toBe(sessionsBefore + 1);
      const stored = sessionRowForToken(harness, sessionCookie.value);
      expect(stored, `${accountKey} session row keyed by hash`).toBeDefined();
      if (stored === undefined) return;
      expect(stored.userId).toBe(expected.id);
      expect(stored.tokenHash).not.toBe(sessionCookie.value);
      expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      // The refreshed csrf cookie is the new session's csrf token.
      expect(csrfCookie.value).toBe(stored.csrfToken);

      const me = await getMe(harness, sessionCookie.value);
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as MeBody;
      expect(meBody.data.id).toBe(expected.id);
      expect(meBody.data.email).toBe(email);
      expect(meBody.data.role).toBe(accountKey === "admin" ? "admin" : "user");
      expect(meBody.data.status).toBe("active");
      expect(meBody.data.email_verified).toBe(true);
      expect(meBody.data.kyc_status).toBe("approved");
    },
  );

  it("rejects unknown keys with 404 NOT_FOUND, no cookie, and no session or audit side effects", async () => {
    for (const accountKey of ["hacker", "hamza", "Karim", "KARIM", ""]) {
      const sessionsBefore = countRows(harness.client, "sessions");
      const auditBefore = demoLoginAuditRows().length;

      const response = await demoLoginResponse(harness, accountKey);
      await expectHttpError(response, 404, "NOT_FOUND");
      expectNoSessionCookie(response);
      expect(countRows(harness.client, "sessions"), `sessions after key "${accountKey}"`).toBe(
        sessionsBefore,
      );
      expect(demoLoginAuditRows().length, `DEMO_LOGIN audit after key "${accountKey}"`).toBe(
        auditBefore,
      );
    }

    // Positive control: the endpoint itself must exist and work, so the
    // generic 404 of a missing route cannot satisfy the assertions above.
    const control = await demoLoginResponse(harness, "karim");
    expect(control.status).toBe(200);
    expect(((await control.json()) as DemoLoginBody).data.email).toBe("karim@souk.ma");
  });

  it("requires a valid CSRF token and creates no session without one", async () => {
    const sessionsBefore = countRows(harness.client, "sessions");
    const auditBefore = demoLoginAuditRows().length;
    harness.rateLimiter.reset();

    const missingBoth = await rawDemoLogin(harness, "karim", { resetLimiter: true });
    await expectHttpError(missingBoth, 403, "CSRF_INVALID");
    expectNoSessionCookie(missingBoth);

    const csrf = await fetchCsrf(harness.app);
    const missingHeader = await rawDemoLogin(harness, "karim", {
      cookies: { [CSRF_COOKIE]: csrf.token },
    });
    await expectHttpError(missingHeader, 403, "CSRF_INVALID");
    expectNoSessionCookie(missingHeader);

    const wrongToken = await rawDemoLogin(harness, "karim", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: "wrong-csrf-token-value-00000000",
    });
    await expectHttpError(wrongToken, 403, "CSRF_INVALID");
    expectNoSessionCookie(wrongToken);

    expect(countRows(harness.client, "sessions")).toBe(sessionsBefore);
    expect(demoLoginAuditRows().length).toBe(auditBefore);

    // Positive control with a valid token, proving the rejections above are
    // the CSRF middleware and not a missing route.
    const control = await demoLoginResponse(harness, "karim");
    expect(control.status).toBe(200);
    expectSessionCookiePresent(control);
  });

  it("allows the first five demo logins in a minute and rate-limits the sixth with Retry-After", async () => {
    harness.rateLimiter.reset();
    const sessionsBefore = countRows(harness.client, "sessions");
    const auditBefore = demoLoginAuditRows().length;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const csrf = await fetchCsrf(harness.app);
      const response = await rawDemoLogin(harness, "karim", {
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
      });
      expect(response.status, `demo login ${attempt + 1} of 5`).toBe(200);
      expect(findSetCookie(response, SESSION_COOKIE)).toBeDefined();
    }
    expect(countRows(harness.client, "sessions")).toBe(sessionsBefore + 5);
    expect(demoLoginAuditRows().length).toBe(auditBefore + 5);

    const csrf = await fetchCsrf(harness.app);
    const denied = await rawDemoLogin(harness, "karim", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    });
    await expectHttpError(denied, 429, "RATE_LIMITED");
    const retryAfter = denied.headers.get("retry-after");
    expect(retryAfter).toMatch(/^\d+$/);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expectNoSessionCookie(denied);
    expect(countRows(harness.client, "sessions")).toBe(sessionsBefore + 5);
    expect(demoLoginAuditRows().length).toBe(auditBefore + 5);

    // Positive control: after a limiter reset a fresh login succeeds, so the
    // 429 above was the limiter and not a broken endpoint.
    const control = await demoLoginResponse(harness, "karim");
    expect(control.status).toBe(200);
  });

  it("writes exactly one DEMO_LOGIN audit row per successful login and none for failures", async () => {
    const karim = userByEmail(harness.client, "karim@souk.ma");
    const idsBefore = new Set(demoLoginAuditRows().map((row) => row.id));

    const failed = await demoLoginResponse(harness, "hacker");
    await expectHttpError(failed, 404, "NOT_FOUND");
    expect(demoLoginAuditRows().length).toBe(idsBefore.size);

    const response = await demoLoginResponse(harness, "karim");
    expect(response.status).toBe(200);

    const added = demoLoginAuditRows().filter((row) => !idsBefore.has(row.id));
    expect(added).toHaveLength(1);
    const row = added[0];
    expect(row?.actorId).toBe(karim.id);
    expect(row?.action).toBe("DEMO_LOGIN");
    expect(row?.entityType).toBe("USER");
    expect(row?.entityId).toBe(karim.id);
    expect(row?.metadataJson).not.toBeNull();
    expect(JSON.parse(row?.metadataJson ?? "null") as unknown).toEqual({
      account_key: "karim",
    });
    expect(row?.ip).toBeNull();
  });

  it("rotates a presented valid session: the old token dies and the new token is the new account", async () => {
    const amina = userByEmail(harness.client, "amina@souk.ma");
    const karim = userByEmail(harness.client, "karim@souk.ma");

    const first = await demoLoginResponse(harness, "amina");
    expect(first.status).toBe(200);
    const cookieA = requireSetCookie(first, SESSION_COOKIE, "demo login amina").value;
    const csrfA = requireSetCookie(first, CSRF_COOKIE, "demo login amina").value;
    expect(sessionRowForToken(harness, cookieA)?.userId).toBe(amina.id);

    const second = await rawDemoLogin(harness, "karim", {
      resetLimiter: true,
      cookies: { [SESSION_COOKIE]: cookieA, [CSRF_COOKIE]: csrfA },
      csrf: csrfA,
      json: {},
    });
    expect(second.status).toBe(200);
    const cookieB = requireSetCookie(second, SESSION_COOKIE, "demo login karim after amina").value;
    expect(cookieB).not.toBe(cookieA);

    const meB = await getMe(harness, cookieB);
    expect(meB.status).toBe(200);
    expect(((await meB.json()) as MeBody).data.email).toBe("karim@souk.ma");
    expect(sessionRowForToken(harness, cookieB)?.userId).toBe(karim.id);

    expect(sessionRowForToken(harness, cookieA)).toBeUndefined();
    const meA = await getMe(harness, cookieA);
    await expectHttpError(meA, 401, "UNAUTHENTICATED");
  });

  it("succeeds with an empty body (no password, no JSON)", async () => {
    harness.rateLimiter.reset();
    const csrf = await fetchCsrf(harness.app);
    const response = await rawDemoLogin(harness, "salma", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as DemoLoginBody;
    expect(body.data.email).toBe("salma@souk.ma");
    expect(body.data.role).toBe("user");
    expect(findSetCookie(response, SESSION_COOKIE)).toBeDefined();
  });

  it("leaves the seeded password login working after a demo login (control)", async () => {
    const demoLogin = await demoLoginResponse(harness, "karim");
    expect(demoLogin.status).toBe(200);

    const login = await loginResponse(harness, "karim@souk.ma", DEMO_PASSWORD);
    expect(login.status).toBe(200);
    const body = (await login.json()) as DemoLoginBody;
    expect(body.data.email).toBe("karim@souk.ma");
    expect(body.data.role).toBe("user");
    const sessionCookie = requireSetCookie(login, SESSION_COOKIE, "password login karim");
    expect(sessionCookie.attributes.has("httponly")).toBe(true);

    const me = await getMe(harness, sessionCookie.value);
    expect(me.status).toBe(200);
    expect(((await me.json()) as MeBody).data.email).toBe("karim@souk.ma");
  });
});

describe("POST /api/v1/demo/login/:accountKey guards on isolated harnesses", () => {
  it("returns 404 DEMO_DISABLED for valid and unknown keys when DEMO_MODE=false, before key validity", async () => {
    await withHarness({ DEMO_MODE: "false" }, async (h) => {
      expect(countRows(h.client, "sessions")).toBe(0);
      for (const accountKey of ["karim", "hacker"]) {
        h.rateLimiter.reset();
        const csrf = await fetchCsrf(h.app);
        const response = await rawDemoLogin(h, accountKey, {
          cookies: { [CSRF_COOKIE]: csrf.token },
          csrf: csrf.token,
          json: {},
        });
        await expectHttpError(response, 404, "DEMO_DISABLED");
        expectNoSessionCookie(response);
        expect(countRows(h.client, "sessions")).toBe(0);
        expect(
          h.client.db.select().from(auditLog).where(eq(auditLog.action, "DEMO_LOGIN")).all(),
        ).toHaveLength(0);
      }
    });
  });

  it("returns 404 NOT_FOUND for a known key on an unseeded database, then succeeds after seeding", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      const response = await demoLoginResponse(h, "karim");
      await expectHttpError(response, 404, "NOT_FOUND");
      expectNoSessionCookie(response);
      expect(countRows(h.client, "sessions")).toBe(0);
      expect(demoLoginAuditRows(h)).toHaveLength(0);

      // Positive control: after the real seed the same key logs in, proving
      // the 404 above was the absent user and not a missing route.
      await seedDemoDataset(h);
      const control = await demoLoginResponse(h, "karim");
      expect(control.status).toBe(200);
      expect(((await control.json()) as DemoLoginBody).data.email).toBe("karim@souk.ma");
    });
  }, 60_000);

  it("rejects a suspended target with 403 ACCOUNT_SUSPENDED and no session, while other accounts still log in", async () => {
    await withHarness({ DEMO_MODE: "true" }, async (h) => {
      await seedDemoDataset(h);
      const adminSession = await loginAsDemoUser(h, "admin@souk.ma");
      const amina = userByEmail(h.client, "amina@souk.ma");

      const suspend = await request(h.app, `/api/v1/admin/users/${amina.id}/suspend`, {
        method: "POST",
        cookies: adminSession.cookies,
        csrf: adminSession.csrfToken,
        headers: { "Idempotency-Key": h.crypto.randomUuid() },
        json: { reason: "Compte suspendu pour le test de connexion démo" },
      });
      expect(suspend.status).toBe(200);

      const sessionsBefore = countRows(h.client, "sessions");
      const response = await demoLoginResponse(h, "amina");
      await expectHttpError(response, 403, "ACCOUNT_SUSPENDED");
      expectNoSessionCookie(response);
      expect(countRows(h.client, "sessions")).toBe(sessionsBefore);
      expect(demoLoginAuditRows(h)).toHaveLength(0);

      const control = await demoLoginResponse(h, "karim");
      expect(control.status).toBe(200);
      expect(((await control.json()) as DemoLoginBody).data.email).toBe("karim@souk.ma");
    });
  }, 60_000);
});

function expectSessionCookiePresent(response: Response): void {
  expect(findSetCookie(response, SESSION_COOKIE)).toBeDefined();
}
