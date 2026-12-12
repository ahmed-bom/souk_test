import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessions, users } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  cookieHeader,
  createTestHttpApp,
  DAY_MS,
  fetchCsrf,
  getOutbox,
  HOUR_MS,
  type ParsedSetCookie,
  request,
  requireSetCookie,
  SESSION_COOKIE,
  SESSION_TOKEN_RE,
  type TestHttpApp,
  tokenFromLink,
  UUID_RE,
} from "../helpers/index.js";

// M2-07 fixed HTTP contract (manager-defined), auth endpoints:
// - GET /api/v1/csrf returns { data: { csrf_token } } and sets an HttpOnly SameSite=Lax
//   csrf cookie. With a session, the cookie/token are the session-bound CSRF token.
// - POST /api/v1/auth/register validates 2-80 name, valid email, and the password rule,
//   creates the user, signs them in, sets a 604800-second HttpOnly session cookie, refreshes
//   the csrf cookie, queues a French verification email, and returns the exact API user.
//   Duplicate email -> 409 EMAIL_TAKEN; invalid input -> 422; 4th per IP/hour -> 429.
// - POST /api/v1/auth/login rotates the supplied session, sets new session+csrf cookies,
//   returns the user, hides whether the email exists, and blocks suspended accounts.
// - POST /api/v1/auth/logout is authenticated and deletes the session.
// - GET /api/v1/me returns the API user plus the minor-unit wallet summary.
// - PATCH /api/v1/me updates the name and snake_case default address.
// - POST /api/v1/me/password checks the current password, validates the new one, keeps the
//   current session, and revokes every other session.
// - Verification, resend, forgot, and reset queue French outbox emails with the token link.
//
// Tests use the real app, real services, real temporary SQLite, real migrations, real
// sessions/CSRF/rate limiting, and a controlled clock. Only the clock and the fresh rate
// limiter are injected. No database, service, or repository is mocked.

const VALID_PASSWORD = "Secret123";
const NEW_PASSWORD = "Nouveau456";
const VALID_REGISTRATION = {
  name: "Karim Haddad",
  email: "karim@example.com",
  password: VALID_PASSWORD,
};

const VALID_ADDRESS = {
  full_name: "Karim Haddad",
  phone: "+212600000000",
  line1: "12 Rue des Orangers",
  line2: "",
  city: "Casablanca",
  postal_code: "20000",
  country: "MA",
};

type ApiUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  email_verified: boolean;
  kyc_status: string;
};

type ApiAddress = typeof VALID_ADDRESS;

type UserResponse = {
  data: ApiUser & { default_address?: ApiAddress | null };
};

type MeResponse = {
  data: ApiUser & {
    default_address?: ApiAddress | null;
    wallet: { mad_available: number; am_available: number; am_held: number };
  };
};

type MessageResponse = { data: { message: string } };
type VerifiedResponse = { data: { verified: boolean } };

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

function expectSessionCookie(
  cookie: ParsedSetCookie,
  options: { secure: boolean; maxAge: string },
): void {
  expect(cookie.value).toMatch(SESSION_TOKEN_RE);
  expect(cookie.attributes.get("httponly")).toBe("");
  expect(cookie.attributes.get("samesite")?.toLowerCase()).toBe("lax");
  expect(cookie.attributes.get("path")).toBe("/");
  expect(cookie.attributes.get("max-age")).toBe(options.maxAge);
  expect(cookie.attributes.has("secure")).toBe(options.secure);
}

function expectCsrfCookie(cookie: ParsedSetCookie, options: { secure: boolean }): void {
  expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  expect(cookie.attributes.get("httponly")).toBe("");
  expect(cookie.attributes.get("samesite")?.toLowerCase()).toBe("lax");
  expect(cookie.attributes.get("path")).toBe("/");
  expect(cookie.attributes.get("max-age")).toBe("604800");
  expect(cookie.attributes.has("secure")).toBe(options.secure);
}

function expectApiUser(user: ApiUser, overrides: Partial<ApiUser> = {}): void {
  expect(user.id).toEqual(expect.any(String));
  expect(user.name).toBe(overrides.name ?? VALID_REGISTRATION.name);
  expect(user.email).toBe(overrides.email ?? VALID_REGISTRATION.email);
  expect(user.role).toBe(overrides.role ?? "user");
  expect(user.status).toBe(overrides.status ?? "active");
  expect(user.email_verified).toBe(overrides.email_verified ?? false);
  expect(user.kyc_status).toBe(overrides.kyc_status ?? "not_submitted");
}

async function register(
  h: TestHttpApp,
  overrides: Partial<typeof VALID_REGISTRATION> = {},
): Promise<{ response: Response; csrfToken: string }> {
  const csrf = await fetchCsrf(h.app);
  const response = await request(h.app, "/api/v1/auth/register", {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: { ...VALID_REGISTRATION, ...overrides },
  });
  return { response, csrfToken: csrf.token };
}

async function sessionFromResponse(
  h: TestHttpApp,
  response: Response,
  userId: string,
): Promise<AuthSessionCookies> {
  const cookie = requireSetCookie(response, SESSION_COOKIE, "session-creating response");
  expect(cookie.value).toMatch(SESSION_TOKEN_RE);

  const csrf = await fetchCsrf(h.app, { [SESSION_COOKIE]: cookie.value });
  expect(csrf.token).toMatch(/^[A-Za-z0-9_-]{32,}$/);

  const cookies = {
    [SESSION_COOKIE]: cookie.value,
    [CSRF_COOKIE]: csrf.token,
  };
  return {
    userId,
    sessionToken: cookie.value,
    csrfToken: csrf.token,
    cookies,
    cookie: cookieHeader(cookies),
  };
}

async function login(
  h: TestHttpApp,
  email: string,
  password: string,
  existing?: AuthSessionCookies,
): Promise<Response> {
  if (existing !== undefined) {
    return request(h.app, "/api/v1/auth/login", {
      cookies: existing.cookies,
      csrf: existing.csrfToken,
      json: { email, password },
    });
  }

  const csrf = await fetchCsrf(h.app);
  return request(h.app, "/api/v1/auth/login", {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: { email, password },
  });
}

async function getMe(
  h: TestHttpApp,
  cookies: Record<string, string | undefined>,
): Promise<Response> {
  return request(h.app, "/api/v1/me", { cookies });
}

async function anonPost(h: TestHttpApp, routePath: string, json: unknown): Promise<Response> {
  const csrf = await fetchCsrf(h.app);
  return request(h.app, routePath, {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json,
  });
}

function outboxFor(h: TestHttpApp, email: string) {
  return getOutbox(h.client).filter((row) => row.toEmail === email);
}

function latestVerificationToken(h: TestHttpApp, email: string): string {
  const rows = outboxFor(h, email).filter((row) => row.tokenLink?.includes("/verifier?") === true);
  const latest = rows.at(-1);
  if (latest === undefined) {
    throw new Error(`No verification email for ${email}`);
  }
  return tokenFromLink(latest.tokenLink);
}

function latestResetToken(h: TestHttpApp, email: string): string {
  const rows = outboxFor(h, email).filter(
    (row) => row.tokenLink?.includes("/reinitialiser?") === true,
  );
  const latest = rows.at(-1);
  if (latest === undefined) {
    throw new Error(`No password reset email for ${email}`);
  }
  return tokenFromLink(latest.tokenLink);
}

describe("GET /api/v1/csrf", () => {
  it("returns the token, sets the exact csrf cookie, and keeps it stable for the same client", async () => {
    const response = await request(harness.app, "/api/v1/csrf");

    expect(response.status).toBe(200);
    const cookie = requireSetCookie(response, CSRF_COOKIE, "GET /api/v1/csrf");
    expectCsrfCookie(cookie, { secure: false });

    const body = (await response.json()) as { data: { csrf_token: string } };
    expect(body).toEqual({ data: { csrf_token: cookie.value } });

    const repeated = await request(harness.app, "/api/v1/csrf", {
      cookies: { [CSRF_COOKIE]: cookie.value },
    });
    expect(repeated.status).toBe(200);
    const repeatedBody = (await repeated.json()) as { data: { csrf_token: string } };
    expect(repeatedBody.data.csrf_token).toBe(cookie.value);
  });

  it("returns the session-bound token after a session exists", async () => {
    const { response } = await register(harness);
    expect(response.status).toBe(201);
    const body = (await response.json()) as UserResponse;
    const session = await sessionFromResponse(harness, response, body.data.id);

    const fetched = await fetchCsrf(harness.app, { [SESSION_COOKIE]: session.sessionToken });
    expect(fetched.token).toBe(session.csrfToken);
  });
});

describe("POST /api/v1/auth/register", () => {
  it("creates the account, signs it in, refreshes csrf, and queues a French verification email", async () => {
    const { response } = await register(harness);

    expect(response.status).toBe(201);
    const body = (await response.json()) as UserResponse;
    expect(body.data).toEqual({
      id: expect.any(String),
      name: VALID_REGISTRATION.name,
      email: VALID_REGISTRATION.email,
      role: "user",
      status: "active",
      email_verified: false,
      kyc_status: "not_submitted",
    });

    const sessionCookie = requireSetCookie(response, SESSION_COOKIE, "register");
    expectSessionCookie(sessionCookie, { secure: false, maxAge: "604800" });
    const csrfCookie = requireSetCookie(response, CSRF_COOKIE, "register");
    expectCsrfCookie(csrfCookie, { secure: false });

    const session = await sessionFromResponse(harness, response, body.data.id);
    expect(csrfCookie.value).toBe(session.csrfToken);

    const sessionRow = harness.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, body.data.id))
      .get();
    expect(sessionRow).toBeDefined();
    expect(sessionRow?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionRow?.tokenHash).not.toBe(sessionCookie.value);

    const me = await getMe(harness, session.cookies);
    expect(me.status).toBe(200);
    expect(((await me.json()) as MeResponse).data.id).toBe(body.data.id);

    const outbox = outboxFor(harness, VALID_REGISTRATION.email);
    expect(outbox).toHaveLength(1);
    const email = outbox[0];
    expect(email).toBeDefined();
    expect(email?.subject).toMatch(/vérifi/i);
    expect(email?.body).toMatch(/bonjour/i);
    expect(email?.tokenLink).toContain("/verifier?token=");
    expect(email?.body).not.toContain(VALID_PASSWORD);
    expect(email?.body).not.toContain(sessionCookie.value);
    expect(JSON.stringify(email)).not.toContain(sessionCookie.value);
  });

  it("normalizes the email and rejects a duplicate with 409 EMAIL_TAKEN", async () => {
    const first = await register(harness);
    expect(first.response.status).toBe(201);

    const second = await request(harness.app, "/api/v1/auth/register", {
      cookies: { [CSRF_COOKIE]: first.csrfToken },
      csrf: first.csrfToken,
      json: {
        ...VALID_REGISTRATION,
        email: `  ${VALID_REGISTRATION.email.toUpperCase()}  `,
      },
    });

    await expectError(second, 409, "EMAIL_TAKEN");
    expect(harness.client.db.select().from(users).all()).toHaveLength(1);
    expect(outboxFor(harness, VALID_REGISTRATION.email)).toHaveLength(1);
  });

  it.each([
    ["name too short", { name: "A" }],
    ["name too long", { name: "A".repeat(81) }],
    ["invalid email", { email: "not-an-email" }],
    ["password too short", { password: "Aa1" }],
    ["password without a digit", { password: "SecretABC" }],
    ["password without a letter", { password: "12345678" }],
    ["empty name", { name: "" }],
    ["empty password", { password: "" }],
  ])("rejects %s with 422 VALIDATION_ERROR", async (_label, overrides) => {
    const { response } = await register(harness, overrides);
    await expectError(response, 422, "VALIDATION_ERROR");
    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });

  it("rejects missing name and password fields with 422 VALIDATION_ERROR", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const missingName = await request(harness.app, "/api/v1/auth/register", {
      cookies,
      csrf: csrf.token,
      json: { email: "missing-name@example.com", password: VALID_PASSWORD },
    });
    await expectError(missingName, 422, "VALIDATION_ERROR");

    const missingPassword = await request(harness.app, "/api/v1/auth/register", {
      cookies,
      csrf: csrf.token,
      json: { name: "Karim Haddad", email: "missing-password@example.com" },
    });
    await expectError(missingPassword, 422, "VALIDATION_ERROR");

    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });

  it("returns 400 MALFORMED_REQUEST for unreadable JSON", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/auth/register", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      raw: "{ broken",
    });

    await expectError(response, 400, "MALFORMED_REQUEST");
    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });

  it("rate-limits the fourth registration per hour per IP with 429 RATE_LIMITED", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    for (let index = 0; index < 3; index += 1) {
      const response = await request(harness.app, "/api/v1/auth/register", {
        cookies,
        csrf: csrf.token,
        json: {
          ...VALID_REGISTRATION,
          email: `register-${index}@example.com`,
        },
      });
      expect(response.status).toBe(201);
    }

    const denied = await request(harness.app, "/api/v1/auth/register", {
      cookies,
      csrf: csrf.token,
      json: { ...VALID_REGISTRATION, email: "register-4@example.com" },
    });

    await expectError(denied, 429, "RATE_LIMITED");
    expect(denied.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(harness.client.db.select().from(users).all()).toHaveLength(3);
  });

  it("marks both session and csrf cookies Secure when COOKIE_SECURE is true", async () => {
    const secure = createTestHttpApp({ env: { COOKIE_SECURE: "true" } });

    try {
      const csrf = await fetchCsrf(secure.app);
      expectCsrfCookie(requireSetCookie(csrf.response, CSRF_COOKIE, "secure csrf"), {
        secure: true,
      });

      const response = await request(secure.app, "/api/v1/auth/register", {
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrf: csrf.token,
        json: VALID_REGISTRATION,
      });
      expect(response.status).toBe(201);
      expectSessionCookie(requireSetCookie(response, SESSION_COOKIE, "secure register"), {
        secure: true,
        maxAge: "604800",
      });
      expectCsrfCookie(requireSetCookie(response, CSRF_COOKIE, "secure register"), {
        secure: true,
      });
    } finally {
      secure.cleanup();
    }
  });
});

describe("POST /api/v1/auth/login", () => {
  it("returns the user, rotates the session, and issues new session and csrf cookies", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);
    const registered = (await registration.response.json()) as UserResponse;
    const first = await sessionFromResponse(harness, registration.response, registered.data.id);

    const response = await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD, first);
    expect(response.status).toBe(200);
    const body = (await response.json()) as UserResponse;
    expectApiUser(body.data, { id: registered.data.id });
    expect(Object.keys(body.data).sort()).toEqual([
      "email",
      "email_verified",
      "id",
      "kyc_status",
      "name",
      "role",
      "status",
    ]);

    const rotatedCookie = requireSetCookie(response, SESSION_COOKIE, "login");
    expectSessionCookie(rotatedCookie, { secure: false, maxAge: "604800" });
    expect(rotatedCookie.value).not.toBe(first.sessionToken);

    const rotated = await sessionFromResponse(harness, response, registered.data.id);
    expect(rotated.csrfToken).not.toBe(first.csrfToken);
    expectCsrfCookie(requireSetCookie(response, CSRF_COOKIE, "login"), { secure: false });

    const oldSession = await getMe(harness, first.cookies);
    await expectError(oldSession, 401, "UNAUTHENTICATED");

    const newSession = await getMe(harness, rotated.cookies);
    expect(newSession.status).toBe(200);
    expect(harness.client.db.select().from(sessions).all()).toHaveLength(1);
  });

  it("uses one identical body and message for an unknown email and a wrong password", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);

    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const unknown = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      json: { email: "inconnu@example.com", password: VALID_PASSWORD },
    });
    const wrongPassword = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      json: { email: VALID_REGISTRATION.email, password: "WrongPass123" },
    });

    const unknownBody = await expectError(unknown, 401, "UNAUTHENTICATED");
    const wrongBody = await expectError(wrongPassword, 401, "UNAUTHENTICATED");

    expect(unknownBody.error.message).toBe(wrongBody.error.message);
    expect(unknownBody.error.details).toEqual(wrongBody.error.details);
    expect(JSON.stringify(unknownBody)).not.toContain("inconnu@example.com");
    expect(JSON.stringify(wrongBody)).not.toContain(VALID_REGISTRATION.email);
    expect(unknown.headers.getSetCookie()).toHaveLength(0);
    expect(wrongPassword.headers.getSetCookie()).toHaveLength(0);
  });

  it("rejects a suspended account with 403 ACCOUNT_SUSPENDED", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);
    const registered = (await registration.response.json()) as UserResponse;

    harness.client.db
      .update(users)
      .set({ status: "SUSPENDED" })
      .where(eq(users.id, registered.data.id))
      .run();

    const response = await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD);
    await expectError(response, 403, "ACCOUNT_SUSPENDED");
  });

  it("rate-limits the sixth login attempt per minute per IP with 429 RATE_LIMITED", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await request(harness.app, "/api/v1/auth/login", {
        cookies,
        csrf: csrf.token,
        json: { email: "missing@example.com", password: "WrongPass123" },
      });
      await expectError(response, 401, "UNAUTHENTICATED");
    }

    const denied = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      json: { email: "missing@example.com", password: "WrongPass123" },
    });

    await expectError(denied, 429, "RATE_LIMITED");
    expect(denied.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("rejects missing and invalid fields with 422 and unreadable JSON with 400", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const missingPassword = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      json: { email: "karim@example.com" },
    });
    await expectError(missingPassword, 422, "VALIDATION_ERROR");

    const invalidEmail = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      json: { email: "not-an-email", password: VALID_PASSWORD },
    });
    await expectError(invalidEmail, 422, "VALIDATION_ERROR");

    const malformed = await request(harness.app, "/api/v1/auth/login", {
      cookies,
      csrf: csrf.token,
      raw: '{"email":',
    });
    await expectError(malformed, 400, "MALFORMED_REQUEST");
  });
});

describe("POST /api/v1/auth/logout", () => {
  it("deletes the session, clears the session cookie, and makes the old cookie unusable", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const response = await request(harness.app, "/api/v1/auth/logout", {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    const cleared = requireSetCookie(response, SESSION_COOKIE, "logout");
    expect(cleared.attributes.get("max-age")).toBe("0");
    expect(cleared.attributes.get("path")).toBe("/");
    expect(cleared.attributes.get("httponly")).toBe("");

    expect(harness.client.db.select().from(sessions).all()).toHaveLength(0);

    const oldSession = await getMe(harness, session.cookies);
    await expectError(oldSession, 401, "UNAUTHENTICATED");
  });

  it("returns 401 UNAUTHENTICATED for an anonymous request carrying a valid csrf token", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/auth/logout", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    });

    await expectError(response, 401, "UNAUTHENTICATED");
  });
});

describe("GET /api/v1/me", () => {
  it("returns 401 UNAUTHENTICATED without a session", async () => {
    const response = await getMe(harness, {});
    await expectError(response, 401, "UNAUTHENTICATED");
  });

  it("returns the API user and the minor-unit wallet summary with zeros for a fresh account", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const response = await getMe(harness, session.cookies);
    expect(response.status).toBe(200);

    const body = (await response.json()) as MeResponse;
    expectApiUser(body.data, { id: registered.data.id });
    expect(body.data.wallet).toEqual({
      mad_available: 0,
      am_available: 0,
      am_held: 0,
    });
    expect(Object.keys(body.data.wallet).sort()).toEqual([
      "am_available",
      "am_held",
      "mad_available",
    ]);
  });

  it("shows the verified flag and the one-time 1000 MAD welcome bonus after verification", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const token = latestVerificationToken(harness, VALID_REGISTRATION.email);
    const verified = await anonPost(harness, "/api/v1/auth/verify-email", { token });
    expect(verified.status).toBe(200);

    const response = await getMe(harness, session.cookies);
    expect(response.status).toBe(200);
    const body = (await response.json()) as MeResponse;
    expect(body.data.email_verified).toBe(true);
    expect(body.data.wallet).toEqual({
      mad_available: 100_000,
      am_available: 0,
      am_held: 0,
    });
  });
});

describe("PATCH /api/v1/me", () => {
  async function registeredSession(): Promise<{
    user: ApiUser;
    session: AuthSessionCookies;
  }> {
    const { response } = await register(harness);
    expect(response.status).toBe(201);
    const body = (await response.json()) as UserResponse;
    const session = await sessionFromResponse(harness, response, body.data.id);
    return { user: body.data, session };
  }

  it("updates the name and the snake_case default address", async () => {
    const { user, session } = await registeredSession();

    const response = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { name: "Karim El Haddad", default_address: VALID_ADDRESS },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as UserResponse;
    expectApiUser(body.data, { id: user.id, name: "Karim El Haddad" });
    expect(body.data.default_address).toEqual(VALID_ADDRESS);
    expect(Object.keys(body.data).sort()).toEqual([
      "default_address",
      "email",
      "email_verified",
      "id",
      "kyc_status",
      "name",
      "role",
      "status",
    ]);

    const row = harness.client.db.select().from(users).where(eq(users.id, user.id)).get();
    expect(row?.name).toBe("Karim El Haddad");
    expect(JSON.parse(row?.defaultAddressJson ?? "null")).toEqual(VALID_ADDRESS);

    const me = await getMe(harness, session.cookies);
    expect(((await me.json()) as MeResponse).data.default_address).toEqual(VALID_ADDRESS);
  });

  it("accepts an address without line2 and with a null line2", async () => {
    const { user, session } = await registeredSession();
    const withoutLine2 = {
      full_name: VALID_ADDRESS.full_name,
      phone: VALID_ADDRESS.phone,
      line1: VALID_ADDRESS.line1,
      city: VALID_ADDRESS.city,
      postal_code: VALID_ADDRESS.postal_code,
      country: VALID_ADDRESS.country,
    };

    const omitted = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { default_address: withoutLine2 },
    });
    expect(omitted.status).toBe(200);
    const omittedBody = (await omitted.json()) as UserResponse;
    expect(omittedBody.data.id).toBe(user.id);
    expect(omittedBody.data.default_address?.full_name).toBe(VALID_ADDRESS.full_name);

    const nulled = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { default_address: { ...VALID_ADDRESS, line2: null } },
    });
    expect(nulled.status).toBe(200);
    const nulledBody = (await nulled.json()) as UserResponse;
    expect(nulledBody.data.default_address?.full_name).toBe(VALID_ADDRESS.full_name);
  });

  it("clears the default address with null", async () => {
    const { user, session } = await registeredSession();

    const set = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { default_address: VALID_ADDRESS },
    });
    expect(set.status).toBe(200);

    const cleared = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { default_address: null },
    });

    expect(cleared.status).toBe(200);
    const body = (await cleared.json()) as UserResponse;
    expect(body.data.default_address).toBeNull();
    expect(body.data.id).toBe(user.id);

    const row = harness.client.db.select().from(users).where(eq(users.id, user.id)).get();
    expect(row?.defaultAddressJson).toBeNull();
  });

  it.each([
    ["country not MA", { country: "FR" }],
    ["phone too short", { phone: "123" }],
    ["full_name too short", { full_name: "A" }],
    ["line1 too short", { line1: "12" }],
    ["city too short", { city: "C" }],
    ["postal_code too short", { postal_code: "20" }],
    ["line2 too long", { line2: "x".repeat(121) }],
  ])("rejects an invalid address (%s) with 422 VALIDATION_ERROR", async (_label, overrides) => {
    const { session } = await registeredSession();

    const response = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { default_address: { ...VALID_ADDRESS, ...overrides } },
    });

    await expectError(response, 422, "VALIDATION_ERROR");
  });

  it("rejects an invalid name with 422 VALIDATION_ERROR", async () => {
    const { session } = await registeredSession();

    const response = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { name: "A" },
    });

    await expectError(response, 422, "VALIDATION_ERROR");
  });

  it("returns 400 MALFORMED_REQUEST for unreadable JSON", async () => {
    const { session } = await registeredSession();

    const response = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: session.cookies,
      csrf: session.csrfToken,
      raw: "not json",
    });

    await expectError(response, 400, "MALFORMED_REQUEST");
  });

  it("returns 401 UNAUTHENTICATED without a session", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      json: { name: "Karim Haddad" },
    });

    await expectError(response, 401, "UNAUTHENTICATED");
  });

  it("only changes the profile of the session owner, never another user", async () => {
    const first = await register(harness);
    expect(first.response.status).toBe(201);
    const firstUser = (await first.response.json()) as UserResponse;
    const firstSession = await sessionFromResponse(harness, first.response, firstUser.data.id);

    const second = await register(harness, {
      email: "autre@example.com",
      name: "Autre Utilisateur",
    });
    expect(second.response.status).toBe(201);
    const secondUser = (await second.response.json()) as UserResponse;
    const secondSession = await sessionFromResponse(harness, second.response, secondUser.data.id);

    const update = await request(harness.app, "/api/v1/me", {
      method: "PATCH",
      cookies: firstSession.cookies,
      csrf: firstSession.csrfToken,
      json: { name: "Karim Modifie" },
    });
    expect(update.status).toBe(200);

    const firstMe = (await (await getMe(harness, firstSession.cookies)).json()) as MeResponse;
    const secondMe = (await (await getMe(harness, secondSession.cookies)).json()) as MeResponse;

    expect(firstMe.data.id).toBe(firstUser.data.id);
    expect(firstMe.data.name).toBe("Karim Modifie");
    expect(secondMe.data.id).toBe(secondUser.data.id);
    expect(secondMe.data.name).toBe("Autre Utilisateur");
  });
});

describe("POST /api/v1/me/password", () => {
  it("changes the password, keeps the current session, and revokes every other session", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);
    const registered = (await registration.response.json()) as UserResponse;
    const first = await sessionFromResponse(harness, registration.response, registered.data.id);

    const loginResponse = await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD);
    expect(loginResponse.status).toBe(200);
    const current = await sessionFromResponse(harness, loginResponse, registered.data.id);
    expect(current.sessionToken).not.toBe(first.sessionToken);

    const response = await request(harness.app, "/api/v1/me/password", {
      cookies: current.cookies,
      csrf: current.csrfToken,
      json: { current_password: VALID_PASSWORD, new_password: NEW_PASSWORD },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as MessageResponse;
    expect(Object.keys(body.data)).toEqual(["message"]);
    expect(body.data.message.length).toBeGreaterThan(0);

    await expectError(await getMe(harness, first.cookies), 401, "UNAUTHENTICATED");
    expect((await getMe(harness, current.cookies)).status).toBe(200);

    expect((await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD)).status).toBe(401);
    expect((await login(harness, VALID_REGISTRATION.email, NEW_PASSWORD)).status).toBe(200);
  });

  it("rejects a wrong current password with 401 and keeps the old password and session", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);
    const registered = (await registration.response.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration.response, registered.data.id);

    const response = await request(harness.app, "/api/v1/me/password", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { current_password: "WrongPass123", new_password: NEW_PASSWORD },
    });
    await expectError(response, 401, "UNAUTHENTICATED");

    expect((await getMe(harness, session.cookies)).status).toBe(200);
    expect((await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD)).status).toBe(200);
  });

  it("rejects an invalid new password with 422 and leaves the old password usable", async () => {
    const registration = await register(harness);
    expect(registration.response.status).toBe(201);
    const registered = (await registration.response.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration.response, registered.data.id);

    const response = await request(harness.app, "/api/v1/me/password", {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { current_password: VALID_PASSWORD, new_password: "Aa1" },
    });
    await expectError(response, 422, "VALIDATION_ERROR");

    expect((await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD)).status).toBe(200);
  });

  it("returns 401 UNAUTHENTICATED without a session", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/me/password", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      json: { current_password: VALID_PASSWORD, new_password: NEW_PASSWORD },
    });

    await expectError(response, 401, "UNAUTHENTICATED");
  });
});

describe("POST /api/v1/auth/verify-email", () => {
  it("verifies once, grants the welcome bonus once, and rejects a reused token", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const token = latestVerificationToken(harness, VALID_REGISTRATION.email);
    const response = await anonPost(harness, "/api/v1/auth/verify-email", { token });

    expect(response.status).toBe(200);
    expect((await response.json()) as VerifiedResponse).toEqual({
      data: { verified: true },
    });

    const me = (await (await getMe(harness, session.cookies)).json()) as MeResponse;
    expect(me.data.email_verified).toBe(true);
    expect(me.data.wallet.mad_available).toBe(100_000);

    const reused = await anonPost(harness, "/api/v1/auth/verify-email", { token });
    await expectError(reused, 422, "VALIDATION_ERROR");

    const again = (await (await getMe(harness, session.cookies)).json()) as MeResponse;
    expect(again.data.wallet.mad_available).toBe(100_000);
  });

  it("rejects an unknown token with 422 VALIDATION_ERROR", async () => {
    const response = await anonPost(harness, "/api/v1/auth/verify-email", {
      token: harness.crypto.randomToken(32),
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });

  it("rejects an expired token with 422 VALIDATION_ERROR and grants nothing", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const token = latestVerificationToken(harness, VALID_REGISTRATION.email);
    harness.advanceClockMs(DAY_MS + 1);

    const response = await anonPost(harness, "/api/v1/auth/verify-email", { token });
    await expectError(response, 422, "VALIDATION_ERROR");

    const me = (await (await getMe(harness, session.cookies)).json()) as MeResponse;
    expect(me.data.email_verified).toBe(false);
    expect(me.data.wallet.mad_available).toBe(0);
  });

  it("rejects invalid input with 422 VALIDATION_ERROR", async () => {
    const missing = await anonPost(harness, "/api/v1/auth/verify-email", {});
    await expectError(missing, 422, "VALIDATION_ERROR");

    const wrongType = await anonPost(harness, "/api/v1/auth/verify-email", { token: 42 });
    await expectError(wrongType, 422, "VALIDATION_ERROR");
  });
});

describe("POST /api/v1/auth/resend-verification", () => {
  it("queues a new mail for an unverified user and queues none for a verified user with the same response", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    expect(outboxFor(harness, VALID_REGISTRATION.email)).toHaveLength(1);

    const first = await request(harness.app, "/api/v1/auth/resend-verification", {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as MessageResponse;
    expect(Object.keys(firstBody.data)).toEqual(["message"]);
    expect(firstBody.data.message.length).toBeGreaterThan(0);
    expect(outboxFor(harness, VALID_REGISTRATION.email)).toHaveLength(2);

    const token = latestVerificationToken(harness, VALID_REGISTRATION.email);
    const verified = await anonPost(harness, "/api/v1/auth/verify-email", { token });
    expect(verified.status).toBe(200);
    const outboxAfterVerification = outboxFor(harness, VALID_REGISTRATION.email).length;

    const second = await request(harness.app, "/api/v1/auth/resend-verification", {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });
    expect(second.status).toBe(202);
    const secondBody = (await second.json()) as MessageResponse;
    expect(secondBody).toEqual(firstBody);
    expect(outboxFor(harness, VALID_REGISTRATION.email)).toHaveLength(outboxAfterVerification);
  });

  it("returns 401 UNAUTHENTICATED without a session", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/auth/resend-verification", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    });
    await expectError(response, 401, "UNAUTHENTICATED");
  });
});

describe("POST /api/v1/auth/forgot-password", () => {
  it("always returns the same 202 body, queues a French reset mail for a known user, and queues none for an unknown one", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);

    const existing = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: VALID_REGISTRATION.email,
    });
    expect(existing.status).toBe(202);
    const existingBody = (await existing.json()) as MessageResponse;
    expect(Object.keys(existingBody.data)).toEqual(["message"]);
    expect(existingBody.data.message.length).toBeGreaterThan(0);
    expect(outboxFor(harness, VALID_REGISTRATION.email)).toHaveLength(2);

    const resetEmails = outboxFor(harness, VALID_REGISTRATION.email).filter(
      (row) => row.tokenLink?.includes("/reinitialiser?") === true,
    );
    expect(resetEmails).toHaveLength(1);
    expect(resetEmails[0]?.subject).toMatch(/réinitialis/i);
    expect(resetEmails[0]?.body).toMatch(/bonjour/i);
    expect(resetEmails[0]?.tokenLink).toContain("/reinitialiser?token=");

    const unknown = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: "inconnu@example.com",
    });
    expect(unknown.status).toBe(202);
    expect((await unknown.json()) as MessageResponse).toEqual(existingBody);
    expect(outboxFor(harness, "inconnu@example.com")).toHaveLength(0);
  });

  it("rejects an invalid email with 422 VALIDATION_ERROR", async () => {
    const response = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: "not-an-email",
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });
});

describe("POST /api/v1/auth/reset-password", () => {
  it("resets the password, revokes all sessions, clears the session cookie, and rejects reuse", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);

    const forgot = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: VALID_REGISTRATION.email,
    });
    expect(forgot.status).toBe(202);
    const token = latestResetToken(harness, VALID_REGISTRATION.email);

    const response = await anonPost(harness, "/api/v1/auth/reset-password", {
      token,
      password: NEW_PASSWORD,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as MessageResponse;
    expect(Object.keys(body.data)).toEqual(["message"]);
    expect(body.data.message.length).toBeGreaterThan(0);

    const cleared = requireSetCookie(response, SESSION_COOKIE, "reset-password");
    expect(cleared.attributes.get("max-age")).toBe("0");
    expect(harness.client.db.select().from(sessions).all()).toHaveLength(0);

    await expectError(await getMe(harness, session.cookies), 401, "UNAUTHENTICATED");
    expect((await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD)).status).toBe(401);
    expect((await login(harness, VALID_REGISTRATION.email, NEW_PASSWORD)).status).toBe(200);

    const reused = await anonPost(harness, "/api/v1/auth/reset-password", {
      token,
      password: "AutrePass789",
    });
    await expectError(reused, 422, "VALIDATION_ERROR");
  });

  it("rejects an unknown token with 422 VALIDATION_ERROR", async () => {
    const response = await anonPost(harness, "/api/v1/auth/reset-password", {
      token: harness.crypto.randomToken(32),
      password: NEW_PASSWORD,
    });
    await expectError(response, 422, "VALIDATION_ERROR");
  });

  it("rejects an expired token with 422 VALIDATION_ERROR", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);

    const forgot = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: VALID_REGISTRATION.email,
    });
    expect(forgot.status).toBe(202);
    const token = latestResetToken(harness, VALID_REGISTRATION.email);

    harness.advanceClockMs(HOUR_MS + 1);

    const response = await anonPost(harness, "/api/v1/auth/reset-password", {
      token,
      password: NEW_PASSWORD,
    });
    await expectError(response, 422, "VALIDATION_ERROR");

    expect((await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD)).status).toBe(200);
  });

  it("rejects an invalid password without consuming the token", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);

    const forgot = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: VALID_REGISTRATION.email,
    });
    expect(forgot.status).toBe(202);
    const token = latestResetToken(harness, VALID_REGISTRATION.email);

    const invalid = await anonPost(harness, "/api/v1/auth/reset-password", {
      token,
      password: "Aa1",
    });
    await expectError(invalid, 422, "VALIDATION_ERROR");

    const valid = await anonPost(harness, "/api/v1/auth/reset-password", {
      token,
      password: NEW_PASSWORD,
    });
    expect(valid.status).toBe(200);
    expect((await login(harness, VALID_REGISTRATION.email, NEW_PASSWORD)).status).toBe(200);
  });

  it("rejects malformed JSON with 400 MALFORMED_REQUEST", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await request(harness.app, "/api/v1/auth/reset-password", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      raw: "{",
    });
    await expectError(response, 400, "MALFORMED_REQUEST");
  });
});

describe("outbox privacy", () => {
  it("never writes the password or any session token into an email", async () => {
    const { response: registration } = await register(harness);
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as UserResponse;
    const session = await sessionFromResponse(harness, registration, registered.data.id);
    expect(getOutbox(harness.client)).toHaveLength(1);

    const loginResponse = await login(harness, VALID_REGISTRATION.email, VALID_PASSWORD, session);
    expect(loginResponse.status).toBe(200);
    const rotated = await sessionFromResponse(harness, loginResponse, registered.data.id);
    expect(getOutbox(harness.client)).toHaveLength(1);

    const forgot = await anonPost(harness, "/api/v1/auth/forgot-password", {
      email: VALID_REGISTRATION.email,
    });
    expect(forgot.status).toBe(202);
    expect(getOutbox(harness.client)).toHaveLength(2);

    for (const email of getOutbox(harness.client)) {
      const raw = JSON.stringify(email);
      expect(raw).not.toContain(VALID_PASSWORD);
      expect(raw).not.toContain(NEW_PASSWORD);
      expect(raw).not.toContain(session.sessionToken);
      expect(raw).not.toContain(rotated.sessionToken);
      expect(raw).not.toContain(session.csrfToken);
      expect(raw).not.toContain(rotated.csrfToken);
      expect(raw).not.toContain(SESSION_COOKIE);
    }
  });
});
