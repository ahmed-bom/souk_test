import path from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import "../../src/app.js";
import type { Config } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import { users } from "../../src/db/schema.js";
import {
  CSRF_COOKIE,
  CSRF_FIELD,
  CSRF_HEADER,
  csrfMiddleware,
} from "../../src/http/middleware/csrf.js";
import { SESSION_COOKIE, sessionMiddleware } from "../../src/http/middleware/session.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type Crypto, createCrypto } from "../../src/lib/crypto.js";
import {
  type AuthService,
  type AuthSession,
  createAuthService,
} from "../../src/services/auth.service.js";
import { countRows, createTestConfig, createTestDb, type TestDb } from "../helpers/index.js";

// M2-03 fixed contract (manager-defined):
// - sessionMiddleware reads the souk_session cookie, loads the session through the real
//   AuthService, and always sets `session` and `user` (null when missing/invalid/expired).
//   It never rejects a request.
// - csrfMiddleware sets a `csrf` cookie on safe methods. With a session it uses the
//   session's csrfToken, otherwise it reuses the cookie or generates a new token.
// - Unsafe methods read X-CSRF-Token, else csrf_token from a form body (never JSON), check
//   the Origin against BASE_URL when present, and require the submitted token to match the
//   cookie and, with a session, the session token.
// - Failures return 403 CSRF_INVALID with details {}, a request_id and X-Request-ID.
// - Every POST is protected, including login, register, password reset, and demo login.
//
// Tests use a real temporary SQLite database, real migrations, real AuthService, real clock,
// and real crypto. Only the clock's real-time source is controlled by the test.

const REAL_NOW = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
const DAY_MS = 86_400_000;
const SESSION_TTL_DAYS = 3;
const FIXED_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CSRF_TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;
const VALID_PASSWORD = "Secret123";

const PROTECTED_POST_PATHS = [
  "/api/v1/auth/register",
  "/api/v1/auth/login",
  "/api/v1/auth/logout",
  "/api/v1/auth/forgot-password",
  "/api/v1/auth/reset-password",
  "/api/v1/auth/verify-email",
  "/api/v1/auth/resend-verification",
  "/api/v1/me/password",
  "/api/v1/demo/login/buyer",
] as const;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type TokenBody = {
  csrf_token?: string;
};

type MeBody = {
  session: {
    sessionId: string;
    csrfToken: string;
    expiresAt: number;
    user: { id: string; email: string; role: string; status: string };
  } | null;
  user: { id: string; email: string; role: string; status: string } | null;
};

type ParsedSetCookie = {
  name: string;
  value: string;
  attributes: Map<string, string>;
};

type Harness = {
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  auth: AuthService;
  advanceClockMs(deltaMs: number): void;
  cleanup(): void;
};

const trackedHarnesses: Harness[] = [];

function createHarness(env: Record<string, string | undefined> = {}): Harness {
  const db: TestDb = createTestDb();

  try {
    const uploadDir = path.join(db.dir, "uploads");
    const config = createTestConfig(db.dbPath, uploadDir, {
      SESSION_TTL_DAYS: String(SESSION_TTL_DAYS),
      ...env,
    });
    let realNow = REAL_NOW;
    const clock = createClock(db.client, () => realNow);
    const crypto = createCrypto();
    const auth = createAuthService({ client: db.client, crypto, clock, config });

    return {
      client: db.client,
      config,
      clock,
      crypto,
      auth,
      advanceClockMs(deltaMs) {
        if (!Number.isSafeInteger(deltaMs)) {
          throw new RangeError("deltaMs must be a safe integer");
        }
        const next = realNow + deltaMs;
        if (!Number.isSafeInteger(next)) {
          throw new RangeError("Clock overflow");
        }
        realNow = next;
      },
      cleanup() {
        db.cleanup();
      },
    };
  } catch (error) {
    db.cleanup();
    throw error;
  }
}

function harness(env: Record<string, string | undefined> = {}): Harness {
  const created = createHarness(env);
  trackedHarnesses.push(created);
  return created;
}

afterEach(() => {
  for (const tracked of trackedHarnesses.splice(0)) {
    tracked.cleanup();
  }
});

function register(h: Harness, email = "karim@example.com"): AuthSession {
  return h.auth.register({
    name: "Karim Haddad",
    email,
    password: VALID_PASSWORD,
  });
}

function createHttpApp(h: Harness, options: { requestId?: string | null } = {}): Hono {
  const requestId = options.requestId === undefined ? FIXED_REQUEST_ID : options.requestId;
  const app = new Hono();

  app.use("*", async (c, next) => {
    if (requestId !== null) {
      c.set("requestId", requestId);
    }
    await next();
  });
  app.use("*", sessionMiddleware(h.auth));
  app.use("*", csrfMiddleware({ config: h.config, crypto: h.crypto }));

  app.on(["GET", "HEAD", "OPTIONS"], "/token", (c) => c.json({ csrf_token: c.get("csrfToken") }));
  app.get("/me", (c) => c.json({ session: c.get("session"), user: c.get("user") }));
  app.post("/submit", (c) => c.json({ ok: true }));
  for (const routePath of PROTECTED_POST_PATHS) {
    app.post(routePath, (c) => c.json({ ok: true }));
  }

  return app;
}

function parseSetCookie(header: string): ParsedSetCookie {
  const segments = header.split(";");
  const pair = segments[0] ?? "";
  const separator = pair.indexOf("=");
  if (separator <= 0) {
    throw new Error(`Invalid Set-Cookie header: ${header}`);
  }

  const attributes = new Map<string, string>();
  for (const segment of segments.slice(1)) {
    const item = segment.trim();
    if (item === "") {
      continue;
    }
    const equals = item.indexOf("=");
    if (equals === -1) {
      attributes.set(item.toLowerCase(), "");
    } else {
      attributes.set(item.slice(0, equals).trim().toLowerCase(), item.slice(equals + 1).trim());
    }
  }

  return {
    name: pair.slice(0, separator).trim(),
    value: pair.slice(separator + 1).trim(),
    attributes,
  };
}

function requireSetCookie(response: Response, name: string, context: string): ParsedSetCookie {
  const cookies = response.headers.getSetCookie().map(parseSetCookie);
  const found = cookies.find((cookie) => cookie.name === name);
  if (found === undefined) {
    throw new Error(
      `${context}: expected a ${name} Set-Cookie header, got ${JSON.stringify(response.headers.getSetCookie())}`,
    );
  }
  return found;
}

function cookieHeader(cookies: Record<string, string | undefined>): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (value !== undefined) {
      parts.push(`${name}=${value}`);
    }
  }
  return parts.join("; ");
}

async function fetchToken(app: Hono, cookie?: string): Promise<{ token: string }> {
  const headers: Record<string, string> = {};
  if (cookie !== undefined) {
    headers.cookie = cookie;
  }

  const response = await app.request("/token", { headers });
  expect(response.status).toBe(200);
  const setCookie = requireSetCookie(response, CSRF_COOKIE, "GET /token");
  expect(setCookie.value).toMatch(CSRF_TOKEN_RE);

  const body = (await response.json()) as TokenBody;
  if (typeof body.csrf_token !== "string") {
    throw new Error("GET /token did not return a csrf_token string");
  }
  expect(body.csrf_token).toBe(setCookie.value);
  return { token: body.csrf_token };
}

type PostOptions = {
  cookie?: string;
  headerToken?: string;
  formToken?: string;
  jsonBody?: unknown;
  origin?: string;
};

async function post(app: Hono, routePath: string, options: PostOptions = {}): Promise<Response> {
  if (options.formToken !== undefined && options.jsonBody !== undefined) {
    throw new Error("A request cannot carry both a form token and a JSON body");
  }

  const headers = new Headers();
  if (options.cookie !== undefined) {
    headers.set("cookie", options.cookie);
  }
  if (options.headerToken !== undefined) {
    headers.set(CSRF_HEADER, options.headerToken);
  }
  if (options.origin !== undefined) {
    headers.set("origin", options.origin);
  }

  let body: string | undefined;
  if (options.formToken !== undefined) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    body = new URLSearchParams({ [CSRF_FIELD]: options.formToken }).toString();
  } else if (options.jsonBody !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.jsonBody);
  }

  return app.request(routePath, {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

async function postMultipart(
  app: Hono,
  routePath: string,
  cookie: string,
  token: string,
): Promise<Response> {
  const form = new FormData();
  form.set(CSRF_FIELD, token);
  return app.request(routePath, { method: "POST", headers: { cookie }, body: form });
}

type CsrfRejectionOptions = {
  requestId?: string;
  leaked?: readonly string[];
};

async function expectCsrfRejected(
  response: Response,
  options: CsrfRejectionOptions = {},
): Promise<void> {
  expect(response.status).toBe(403);
  const headerRequestId = response.headers.get("x-request-id");
  if (headerRequestId === null) {
    throw new Error("A CSRF rejection must set X-Request-ID");
  }
  expect(headerRequestId).toMatch(UUID_RE);
  if (options.requestId !== undefined) {
    expect(headerRequestId).toBe(options.requestId);
  }
  expect(response.headers.get("content-type")).toContain("application/json");

  const raw = await response.text();
  for (const leaked of options.leaked ?? []) {
    expect(raw).not.toContain(leaked);
  }

  const body = JSON.parse(raw) as ErrorEnvelope;
  expect(body.error.code).toBe("CSRF_INVALID");
  expect(body.error.message).toBe("Jeton CSRF invalide.");
  expect(body.error.details).toEqual({});
  expect(body.error.request_id).toBe(headerRequestId);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message", "request_id"]);
}

function expectNullSession(body: MeBody): void {
  expect(body.session).toBeNull();
  expect(body.user).toBeNull();
}

describe("CSRF middleware", () => {
  it("uses the fixed cookie, header, and form field names", () => {
    expect(SESSION_COOKIE).toBe("souk_session");
    expect(CSRF_COOKIE).toBe("csrf");
    expect(CSRF_HEADER).toBe("X-CSRF-Token");
    expect(CSRF_FIELD).toBe("csrf_token");
  });

  it("sets an HttpOnly SameSite=Lax csrf cookie and keeps the token stable across GETs", async () => {
    const h = harness();
    const app = createHttpApp(h);

    const first = await app.request("/token");
    expect(first.status).toBe(200);
    const firstCookie = requireSetCookie(first, CSRF_COOKIE, "initial GET /token");
    expect(firstCookie.value).toMatch(CSRF_TOKEN_RE);
    expect(firstCookie.attributes.get("httponly")).toBe("");
    expect(firstCookie.attributes.get("samesite")?.toLowerCase()).toBe("lax");
    expect(firstCookie.attributes.get("path")).toBe("/");
    expect(firstCookie.attributes.get("max-age")).toBe(String(SESSION_TTL_DAYS * 86_400));
    expect(firstCookie.attributes.has("secure")).toBe(false);

    const firstBody = (await first.json()) as TokenBody;
    expect(firstBody.csrf_token).toBe(firstCookie.value);

    const second = await app.request("/token", {
      headers: { cookie: cookieHeader({ [CSRF_COOKIE]: firstCookie.value }) },
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as TokenBody;
    expect(secondBody.csrf_token).toBe(firstCookie.value);

    const secondCookie = second.headers
      .getSetCookie()
      .map(parseSetCookie)
      .find((cookie) => cookie.name === CSRF_COOKIE);
    if (secondCookie !== undefined) {
      expect(secondCookie.value).toBe(firstCookie.value);
    }
  });

  it("adds Secure to the csrf cookie when COOKIE_SECURE is true", async () => {
    const h = harness({ COOKIE_SECURE: "true" });
    const app = createHttpApp(h);

    const response = await app.request("/token");
    expect(response.status).toBe(200);
    const cookie = requireSetCookie(response, CSRF_COOKIE, "GET /token with COOKIE_SECURE");
    expect(cookie.attributes.has("secure")).toBe(true);
    expect(cookie.attributes.get("httponly")).toBe("");
    expect(cookie.attributes.get("samesite")?.toLowerCase()).toBe("lax");
    expect(cookie.attributes.get("path")).toBe("/");
    expect(cookie.attributes.get("max-age")).toBe(String(SESSION_TTL_DAYS * 86_400));
  });

  it("accepts header and form tokens for anonymous POSTs and rejects missing or wrong tokens", async () => {
    const h = harness();
    const app = createHttpApp(h);
    const { token } = await fetchToken(app);
    const cookie = cookieHeader({ [CSRF_COOKIE]: token });

    const headerResponse = await post(app, "/submit", { cookie, headerToken: token });
    expect(headerResponse.status).toBe(200);

    const formResponse = await post(app, "/submit", { cookie, formToken: token });
    expect(formResponse.status).toBe(200);

    const multipartResponse = await postMultipart(app, "/submit", cookie, token);
    expect(multipartResponse.status).toBe(200);

    const missingToken = await post(app, "/submit", { cookie });
    await expectCsrfRejected(missingToken, { leaked: [token] });

    const wrongToken = h.crypto.randomCsrfToken();
    expect(wrongToken).not.toBe(token);
    const wrongHeader = await post(app, "/submit", { cookie, headerToken: wrongToken });
    await expectCsrfRejected(wrongHeader, { leaked: [token, wrongToken] });

    const wrongForm = await post(app, "/submit", { cookie, formToken: wrongToken });
    await expectCsrfRejected(wrongForm, { leaked: [token, wrongToken] });

    const missingCookie = await post(app, "/submit", { headerToken: token });
    await expectCsrfRejected(missingCookie, { leaked: [token] });

    const missingCookieForm = await post(app, "/submit", { formToken: token });
    await expectCsrfRejected(missingCookieForm, { leaked: [token] });
  });

  it("binds the csrf token to the session and requires both the cookie and session token", async () => {
    const h = harness();
    const session = register(h);
    const app = createHttpApp(h);
    const anonymous = await fetchToken(app);

    const getWithSession = await app.request("/token", {
      headers: {
        cookie: cookieHeader({
          [SESSION_COOKIE]: session.token,
          [CSRF_COOKIE]: anonymous.token,
        }),
      },
    });
    expect(getWithSession.status).toBe(200);
    const refreshed = requireSetCookie(getWithSession, CSRF_COOKIE, "GET /token with session");
    expect(refreshed.value).toBe(session.csrfToken);
    const getBody = (await getWithSession.json()) as TokenBody;
    expect(getBody.csrf_token).toBe(session.csrfToken);

    const bothCookies = cookieHeader({
      [SESSION_COOKIE]: session.token,
      [CSRF_COOKIE]: session.csrfToken,
    });
    const valid = await post(app, "/submit", {
      cookie: bothCookies,
      headerToken: session.csrfToken,
    });
    expect(valid.status).toBe(200);

    const onlyCookieMatches = await post(app, "/submit", {
      cookie: cookieHeader({
        [SESSION_COOKIE]: session.token,
        [CSRF_COOKIE]: anonymous.token,
      }),
      headerToken: anonymous.token,
    });
    await expectCsrfRejected(onlyCookieMatches, {
      leaked: [anonymous.token, session.csrfToken],
    });

    const onlySessionMatches = await post(app, "/submit", {
      cookie: cookieHeader({
        [SESSION_COOKIE]: session.token,
        [CSRF_COOKIE]: anonymous.token,
      }),
      headerToken: session.csrfToken,
    });
    await expectCsrfRejected(onlySessionMatches, {
      leaked: [anonymous.token, session.csrfToken],
    });

    const missingCookie = await post(app, "/submit", {
      cookie: cookieHeader({ [SESSION_COOKIE]: session.token }),
      headerToken: session.csrfToken,
    });
    await expectCsrfRejected(missingCookie, { leaked: [session.csrfToken] });

    const otherSession = register(h, "other@example.com");
    const foreignSessionToken = await post(app, "/submit", {
      cookie: cookieHeader({
        [SESSION_COOKIE]: session.token,
        [CSRF_COOKIE]: otherSession.csrfToken,
      }),
      headerToken: otherSession.csrfToken,
    });
    await expectCsrfRejected(foreignSessionToken, {
      leaked: [otherSession.csrfToken, session.csrfToken],
    });
  });

  it("accepts the configured Origin and rejects mismatched or malformed Origins", async () => {
    const h = harness();
    const app = createHttpApp(h);
    const { token } = await fetchToken(app);
    const cookie = cookieHeader({ [CSRF_COOKIE]: token });
    const configuredOrigin = new URL(h.config.baseUrl).origin;

    const matching = await post(app, "/submit", {
      cookie,
      headerToken: token,
      origin: configuredOrigin,
    });
    expect(matching.status).toBe(200);

    const absent = await post(app, "/submit", { cookie, headerToken: token });
    expect(absent.status).toBe(200);

    const mismatched = await post(app, "/submit", {
      cookie,
      headerToken: token,
      origin: "http://evil.example",
    });
    await expectCsrfRejected(mismatched, { leaked: [token] });

    const wrongScheme = await post(app, "/submit", {
      cookie,
      headerToken: token,
      origin: "https://localhost:3000",
    });
    await expectCsrfRejected(wrongScheme, { leaked: [token] });

    const malformed = await post(app, "/submit", {
      cookie,
      headerToken: token,
      origin: "not a valid origin",
    });
    await expectCsrfRejected(malformed, { leaked: [token] });
  });

  it("protects every auth and demo POST path when the token is missing", async () => {
    const h = harness();
    const app = createHttpApp(h);
    const { token } = await fetchToken(app);
    const cookie = cookieHeader({ [CSRF_COOKIE]: token });

    for (const routePath of PROTECTED_POST_PATHS) {
      const response = await post(app, routePath, { cookie });
      await expectCsrfRejected(response, { leaked: [token] });
    }

    const validLogin = await post(app, "/api/v1/auth/login", { cookie, headerToken: token });
    expect(validLogin.status).toBe(200);
  });

  it("sets null session and user for missing, invalid, expired, and suspended sessions", async () => {
    const h = harness();
    const app = createHttpApp(h);

    const anonymous = await app.request("/me");
    expect(anonymous.status).toBe(200);
    expectNullSession((await anonymous.json()) as MeBody);

    const session = register(h);
    const valid = await app.request("/me", {
      headers: { cookie: cookieHeader({ [SESSION_COOKIE]: session.token }) },
    });
    expect(valid.status).toBe(200);
    const validBody = (await valid.json()) as MeBody;
    if (validBody.session === null || validBody.user === null) {
      throw new Error("A valid session cookie must load the session and user");
    }
    expect(validBody.session.sessionId).toEqual(expect.any(String));
    expect(validBody.session.csrfToken).toBe(session.csrfToken);
    expect(validBody.session.expiresAt).toBe(session.expiresAt);
    expect(validBody.user.id).toBe(session.user.id);
    expect(validBody.user.email).toBe(session.user.email);
    expect(validBody.user.role).toBe("USER");
    expect(validBody.user.status).toBe("ACTIVE");

    const invalid = await app.request("/me", {
      headers: {
        cookie: cookieHeader({ [SESSION_COOKIE]: h.crypto.randomSessionToken() }),
      },
    });
    expect(invalid.status).toBe(200);
    expectNullSession((await invalid.json()) as MeBody);

    h.advanceClockMs(SESSION_TTL_DAYS * DAY_MS + 1);
    const expired = await app.request("/me", {
      headers: { cookie: cookieHeader({ [SESSION_COOKIE]: session.token }) },
    });
    expect(expired.status).toBe(200);
    expectNullSession((await expired.json()) as MeBody);
    expect(countRows(h.client, "sessions")).toBe(0);

    const suspendedSession = register(h, "suspended@example.com");
    h.client.db
      .update(users)
      .set({ status: "SUSPENDED" })
      .where(eq(users.id, suspendedSession.user.id))
      .run();
    const suspended = await app.request("/me", {
      headers: { cookie: cookieHeader({ [SESSION_COOKIE]: suspendedSession.token }) },
    });
    expect(suspended.status).toBe(200);
    expectNullSession((await suspended.json()) as MeBody);
    expect(countRows(h.client, "sessions")).toBe(0);
  });

  it("allows GET, HEAD, and OPTIONS without a token and never parses JSON bodies", async () => {
    const h = harness();
    const app = createHttpApp(h);

    const get = await app.request("/token");
    expect(get.status).toBe(200);
    requireSetCookie(get, CSRF_COOKIE, "GET /token");

    const head = await app.request("/token", { method: "HEAD" });
    expect(head.status).toBe(200);
    requireSetCookie(head, CSRF_COOKIE, "HEAD /token");

    const options = await app.request("/token", { method: "OPTIONS" });
    expect(options.status).toBe(200);
    requireSetCookie(options, CSRF_COOKIE, "OPTIONS /token");

    const safeWithForeignOrigin = await app.request("/token", {
      headers: { origin: "http://evil.example" },
    });
    expect(safeWithForeignOrigin.status).toBe(200);

    const { token } = await fetchToken(app);
    const cookie = cookieHeader({ [CSRF_COOKIE]: token });

    const jsonWithHeader = await post(app, "/submit", {
      cookie,
      headerToken: token,
      jsonBody: { ignored: true },
    });
    expect(jsonWithHeader.status).toBe(200);

    const jsonWithoutHeader = await post(app, "/submit", {
      cookie,
      jsonBody: { [CSRF_FIELD]: token },
    });
    await expectCsrfRejected(jsonWithoutHeader, { leaked: [token] });
  });

  it("returns a CSRF_INVALID envelope with the context request id or a generated UUID", async () => {
    const h = harness();

    const withContextId = createHttpApp(h, { requestId: FIXED_REQUEST_ID });
    const fixed = await post(withContextId, "/submit");
    await expectCsrfRejected(fixed, { requestId: FIXED_REQUEST_ID });

    const withoutContextId = createHttpApp(h, { requestId: null });
    const generated = await post(withoutContextId, "/submit");
    await expectCsrfRejected(generated);
  });
});
