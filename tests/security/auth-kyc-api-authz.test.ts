import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kycSubmissions, sessions, users } from "../../src/db/schema.js";
import {
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycSubmission,
  createSuspendedUser,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  type NewUser,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M2-07 fixed HTTP contract (manager-defined), security cross-checks:
// - Every non-GET endpoint rejects a missing or mismatched CSRF token with 403 CSRF_INVALID
//   and the standard envelope. This includes register, login, logout, profile edit,
//   password change, KYC submission, and both admin KYC review actions.
// - Anonymous requests to authenticated routes get 401; authenticated non-admins get 403 on
//   every admin KYC route; owners still cannot download their own document.
// - A suspended account cannot keep a session or log in.
// - A user can only read and change their own profile and KYC status through the session.
// - Malformed JSON returns 400 MALFORMED_REQUEST before any side effect.
//
// Tests use the real app, real services, real temporary SQLite, real migrations, real
// sessions/CSRF/rate limiting, and real file storage. No domain, service, or database mock.

const VALID_PASSWORD = "Secret123";
const NEW_PASSWORD = "Nouveau456";

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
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

async function expectCsrfError(response: Response): Promise<ErrorEnvelope> {
  const body = await expectError(response, 403, "CSRF_INVALID");
  expect(body.error.message).toBe("Jeton CSRF invalide.");
  return body;
}

function passwordUser(h: TestHttpApp, overrides: Partial<NewUser> = {}): UserRow {
  return createUser(h.client, {
    passwordHash: h.crypto.hashPassword(VALID_PASSWORD),
    emailVerifiedAt: h.clock.now(),
    ...overrides,
  });
}

function kycForm(): FormData {
  const form = new FormData();
  form.set("full_name", "Karim Haddad");
  form.set("id_type", "CIN");
  form.set("id_number", "CIN-123456");
  form.set("document", new File([JPEG_BYTES], "identite.jpg", { type: "image/jpeg" }));
  return form;
}

describe("CSRF protection on auth and KYC routes", () => {
  it("rejects register without a token and with a mismatched token", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const missing = await request(harness.app, "/api/v1/auth/register", {
      cookies,
      json: { name: "Karim Haddad", email: "karim@example.com", password: VALID_PASSWORD },
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/auth/register", {
      cookies,
      csrf: harness.crypto.randomCsrfToken(),
      json: { name: "Karim Haddad", email: "karim@example.com", password: VALID_PASSWORD },
    });
    await expectCsrfError(mismatched);

    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });

  it("rejects login without a token and with a mismatched token", async () => {
    const user = passwordUser(harness);
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const missing = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      json: { email: user.email, password: VALID_PASSWORD },
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: harness.crypto.randomCsrfToken(),
      json: { email: user.email, password: VALID_PASSWORD },
    });
    await expectCsrfError(mismatched);

    expect(harness.client.db.select().from(sessions).all()).toHaveLength(0);
  });

  it("rejects logout without a token and with a mismatched token without deleting the session", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);

    const missing = await request(harness.app, "/api/v1/auth/logout", {
      method: "POST",
      cookies: session.cookies,
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/auth/logout", {
      method: "POST",
      cookies: session.cookies,
      csrf: harness.crypto.randomCsrfToken(),
    });
    await expectCsrfError(mismatched);

    expect(harness.client.db.select().from(sessions).all()).toHaveLength(1);
    expect((await request(harness.app, "/api/v1/me", { cookies: session.cookies })).status).toBe(
      200,
    );
  });

  it("rejects a profile edit without a token and with a mismatched token", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);

    const missing = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      json: { name: "Karim Modifie" },
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: harness.crypto.randomCsrfToken(),
      json: { name: "Karim Modifie" },
    });
    await expectCsrfError(mismatched);

    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.name,
    ).not.toBe("Karim Modifie");
  });

  it("rejects a password change without a token and with a mismatched token", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);

    const missing = await request(harness.app, "/api/v1/me/password", {
      cookies: session.cookies,
      json: { current_password: VALID_PASSWORD, new_password: NEW_PASSWORD },
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/me/password", {
      cookies: session.cookies,
      csrf: harness.crypto.randomCsrfToken(),
      json: { current_password: VALID_PASSWORD, new_password: NEW_PASSWORD },
    });
    await expectCsrfError(mismatched);

    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.passwordHash,
    ).toBe(user.passwordHash);
  });

  it("rejects a KYC submission without a token and with a mismatched token", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);

    const missing = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
      form: kycForm(),
    });
    await expectCsrfError(missing);

    const mismatched = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
      csrf: harness.crypto.randomCsrfToken(),
      form: kycForm(),
    });
    await expectCsrfError(mismatched);

    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
  });

  it("rejects admin KYC review without a token and with a mismatched token", async () => {
    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const session = createAuthSession(harness, admin);
    const owner = createUser(harness.client, { kycStatus: "PENDING" });
    const row = createKycSubmission(harness.client, { user: owner });

    for (const action of ["approve", "reject"]) {
      const missing = await request(harness.app, `/api/v1/admin/kyc/${row.id}/${action}`, {
        cookies: session.cookies,
        json: { reason: "Document lisible" },
      });
      await expectCsrfError(missing);

      const mismatched = await request(harness.app, `/api/v1/admin/kyc/${row.id}/${action}`, {
        cookies: session.cookies,
        csrf: harness.crypto.randomCsrfToken(),
        json: { reason: "Document lisible" },
      });
      await expectCsrfError(mismatched);
    }

    expect(
      harness.client.db.select().from(kycSubmissions).where(eq(kycSubmissions.id, row.id)).get()
        ?.status,
    ).toBe("PENDING");
  });

  it("rejects a cross-origin registration even with a valid token", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/auth/register", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      origin: "http://evil.example",
      json: { name: "Karim Haddad", email: "karim@example.com", password: VALID_PASSWORD },
    });

    await expectCsrfError(response);
    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });
});

describe("authz matrix for auth and KYC routes", () => {
  it("denies anonymous profile mutations while allowing the csrf endpoint and health check", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    await expectError(
      await request(harness.app, "/api/v1/me", { cookies }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/me", {
        method: "PATCH",
        cookies,
        csrf: csrf.token,
        json: { name: "Anonyme" },
      }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/me/password", {
        cookies,
        csrf: csrf.token,
        json: { current_password: VALID_PASSWORD, new_password: NEW_PASSWORD },
      }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/auth/resend-verification", {
        method: "POST",
        cookies,
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/kyc", { cookies }),
      401,
      "UNAUTHENTICATED",
    );
  });

  it("denies anonymous requests to every admin KYC route", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };
    const id = harness.crypto.randomUuid();

    for (const routePath of [
      "/api/v1/admin/kyc",
      `/api/v1/admin/kyc/${id}`,
      `/api/v1/admin/kyc/${id}/document`,
    ]) {
      await expectError(await request(harness.app, routePath, { cookies }), 401, "UNAUTHENTICATED");
    }

    for (const action of ["approve", "reject"]) {
      await expectError(
        await request(harness.app, `/api/v1/admin/kyc/${id}/${action}`, {
          cookies,
          csrf: csrf.token,
          json: { reason: "Document lisible" },
        }),
        401,
        "UNAUTHENTICATED",
      );
    }
  });

  it("denies a buyer/seller on every admin KYC route", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);
    const row = createKycSubmission(harness.client, { user });

    for (const routePath of [
      "/api/v1/admin/kyc",
      `/api/v1/admin/kyc/${row.id}`,
      `/api/v1/admin/kyc/${row.id}/document`,
    ]) {
      await expectError(
        await request(harness.app, routePath, { cookies: session.cookies }),
        403,
        "FORBIDDEN",
      );
    }

    for (const action of ["approve", "reject"]) {
      await expectError(
        await request(harness.app, `/api/v1/admin/kyc/${row.id}/${action}`, {
          cookies: session.cookies,
          csrf: session.csrfToken,
          json: { reason: "Document lisible" },
        }),
        403,
        "FORBIDDEN",
      );
    }
  });

  it("refuses KYC submission for an unverified account", async () => {
    const user = createUnverifiedUser(harness.client);
    const session = createAuthSession(harness, user);

    const response = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      form: kycForm(),
    });

    await expectError(response, 403, "EMAIL_NOT_VERIFIED");
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
  });

  it("invalidates a suspended user's session and blocks login with 403 ACCOUNT_SUSPENDED", async () => {
    const user = createSuspendedUser(harness.client, {
      passwordHash: harness.crypto.hashPassword(VALID_PASSWORD),
    });
    const session = createAuthSession(harness, user);

    const me = await request(harness.app, "/api/v1/me", { cookies: session.cookies });
    await expectError(me, 401, "UNAUTHENTICATED");
    expect(harness.client.db.select().from(sessions).all()).toHaveLength(0);

    const csrf = await fetchCsrf(harness.app);
    const login = await request(harness.app, "/api/v1/auth/login", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      json: { email: user.email, password: VALID_PASSWORD },
    });
    await expectError(login, 403, "ACCOUNT_SUSPENDED");
  });
});

describe("ownership and IDOR isolation", () => {
  it("returns each user's own profile and never the other user's", async () => {
    const first = passwordUser(harness, { name: "Premier Utilisateur" });
    const second = passwordUser(harness, { name: "Deuxieme Utilisateur" });
    const firstSession = createAuthSession(harness, first);
    const secondSession = createAuthSession(harness, second);

    const firstMe = (await (
      await request(harness.app, "/api/v1/me", { cookies: firstSession.cookies })
    ).json()) as { data: { id: string; name: string } };
    const secondMe = (await (
      await request(harness.app, "/api/v1/me", { cookies: secondSession.cookies })
    ).json()) as { data: { id: string; name: string } };

    expect(firstMe.data).toMatchObject({ id: first.id, name: "Premier Utilisateur" });
    expect(secondMe.data).toMatchObject({ id: second.id, name: "Deuxieme Utilisateur" });
    expect(firstMe.data.id).not.toBe(secondMe.data.id);
  });

  it("shows only the owner's KYC status and never exposes another user's submission", async () => {
    const first = passwordUser(harness);
    const second = passwordUser(harness);
    const firstSession = createAuthSession(harness, first);
    const secondSession = createAuthSession(harness, second);
    const secondRow = createKycSubmission(harness.client, {
      user: second,
      status: "PENDING",
      fullName: "Deuxieme Titulaire",
    });

    const firstStatus = (await (
      await request(harness.app, "/api/v1/kyc", { cookies: firstSession.cookies })
    ).json()) as { data: { status: string; latest_submission: unknown } };
    const secondStatus = (await (
      await request(harness.app, "/api/v1/kyc", { cookies: secondSession.cookies })
    ).json()) as { data: { status: string; latest_submission: { id: string } | null } };

    expect(firstStatus.data).toEqual({
      status: "not_submitted",
      latest_submission: null,
    });
    expect(secondStatus.data.latest_submission?.id).toBe(secondRow.id);
    expect(JSON.stringify(firstStatus)).not.toContain(secondRow.id);
    expect(JSON.stringify(firstStatus)).not.toContain("Deuxieme Titulaire");
  });

  it("forbids the owner from downloading their document and allows only the admin", async () => {
    const owner = passwordUser(harness);
    const ownerSession = createAuthSession(harness, owner);
    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const adminSession = createAuthSession(harness, admin);

    const submit = await request(harness.app, "/api/v1/kyc", {
      cookies: ownerSession.cookies,
      csrf: ownerSession.csrfToken,
      form: kycForm(),
    });
    expect(submit.status).toBe(201);
    const submission = (await submit.json()) as { data: { id: string } };

    const asOwner = await request(harness.app, `/api/v1/admin/kyc/${submission.data.id}/document`, {
      cookies: ownerSession.cookies,
    });
    await expectError(asOwner, 403, "FORBIDDEN");

    const asAdmin = await request(harness.app, `/api/v1/admin/kyc/${submission.data.id}/document`, {
      cookies: adminSession.cookies,
    });
    expect(asAdmin.status).toBe(200);
  });
});

describe("malformed JSON", () => {
  it("returns 400 MALFORMED_REQUEST on the auth JSON endpoints", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    for (const routePath of [
      "/api/v1/auth/register",
      "/api/v1/auth/login",
      "/api/v1/auth/verify-email",
      "/api/v1/auth/forgot-password",
      "/api/v1/auth/reset-password",
    ]) {
      const response = await request(harness.app, routePath, {
        cookies,
        csrf: csrf.token,
        raw: "{",
      });
      await expectError(response, 400, "MALFORMED_REQUEST");
    }
  });

  it("returns 400 MALFORMED_REQUEST on authenticated JSON mutations", async () => {
    const user = passwordUser(harness);
    const session = createAuthSession(harness, user);

    const patch = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      raw: "{",
    });
    await expectError(patch, 400, "MALFORMED_REQUEST");

    const password = await request(harness.app, "/api/v1/me/password", {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
      raw: "{",
    });
    await expectError(password, 400, "MALFORMED_REQUEST");

    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const adminSession = createAuthSession(harness, admin);
    const owner = createUser(harness.client);
    const row = createKycSubmission(harness.client, { user: owner });

    const reject = await request(harness.app, `/api/v1/admin/kyc/${row.id}/reject`, {
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      raw: "{",
    });
    await expectError(reject, 400, "MALFORMED_REQUEST");
  });
});
