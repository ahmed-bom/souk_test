import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { DbClient } from "../../src/db/client.js";
import { appSettings, users } from "../../src/db/schema.js";
import { createAdmin, type UserRow } from "./factories.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  cookieHeader,
  createAuthSession,
  fetchCsrf,
  type RequestOptions,
  request,
  requireSetCookie,
  SESSION_COOKIE,
  SESSION_TOKEN_RE,
  type TestHttpApp,
  UUID_RE,
} from "./http.js";

// Shared helpers for the M7-05 demo reset contract. Everything goes through the
// real Hono app, real services, and the real temporary SQLite database. The only
// test double used here is the rate-limiter reset explicitly allowed by
// docs/TESTING.md (the frozen test clock would otherwise exhaust the per-IP
// login window after five logins).

export const DEMO_PASSWORD = "Demo1234!";
export const ADMIN_DEMO_RESET_PATH = "/api/v1/admin/demo/reset";
export const ALIAS_DEMO_RESET_PATH = "/api/v1/demo/reset";
export const DEMO_RESET_PATHS = [ADMIN_DEMO_RESET_PATH, ALIAS_DEMO_RESET_PATH] as const;

export type DemoResetCounts = {
  users: number;
  listings: number;
  offers: number;
  orders: number;
};

export type DemoResetBody = { data: DemoResetCounts };

export type HttpErrorBody = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

/** Assert the exact shared error envelope used across the API suite. */
export async function expectHttpError(
  response: Response,
  status: number,
  code: string,
): Promise<HttpErrorBody> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as HttpErrorBody;
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

export function userByEmail(client: DbClient, email: string): UserRow {
  const row = client.db.select().from(users).where(eq(users.email, email)).get();
  if (row === undefined) {
    throw new Error(`Expected a seeded user with email ${email}`);
  }
  return row;
}

/** Raw login response (anon CSRF, fresh rate-limit window). */
export async function loginResponse(
  harness: TestHttpApp,
  email: string,
  password: string = DEMO_PASSWORD,
): Promise<Response> {
  harness.rateLimiter.reset();
  const csrf = await fetchCsrf(harness.app);
  return request(harness.app, "/api/v1/auth/login", {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: { email, password },
  });
}

/** Log in through the real API and return browser-style session cookies. */
export async function loginAsDemoUser(
  harness: TestHttpApp,
  email: string,
  password: string = DEMO_PASSWORD,
): Promise<AuthSessionCookies> {
  const response = await loginResponse(harness, email, password);
  if (response.status !== 200) {
    throw new Error(`Login for ${email} returned ${response.status}, expected 200`);
  }

  const sessionCookie = requireSetCookie(response, SESSION_COOKIE, `login ${email}`);
  if (!SESSION_TOKEN_RE.test(sessionCookie.value)) {
    throw new Error(`Login for ${email} returned a malformed session cookie`);
  }
  const csrf = await fetchCsrf(harness.app, { [SESSION_COOKIE]: sessionCookie.value });
  const cookies = {
    [SESSION_COOKIE]: sessionCookie.value,
    [CSRF_COOKIE]: csrf.token,
  };
  return {
    userId: userByEmail(harness.client, email).id,
    sessionToken: sessionCookie.value,
    csrfToken: csrf.token,
    cookie: cookieHeader(cookies),
    cookies,
  };
}

export type DemoResetRequestOptions = {
  cookies?: Record<string, string | undefined>;
  cookie?: string;
  csrf?: string;
  /** Undefined omits the header; null generates a fresh UUID key. */
  idempotencyKey?: string | null;
  headers?: Record<string, string>;
};

/** POST a demo reset with full control over cookies/CSRF/idempotency for authz tests. */
export async function rawDemoReset(
  harness: TestHttpApp,
  path: string,
  options: DemoResetRequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.idempotencyKey === null) {
    headers["Idempotency-Key"] = harness.crypto.randomUuid();
  } else if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  const requestOptions: RequestOptions = {
    method: "POST",
    headers,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.cookies === undefined ? {} : { cookies: options.cookies }),
    ...(options.csrf === undefined ? {} : { csrf: options.csrf }),
  };
  return request(harness.app, path, requestOptions);
}

/** Standard successful-shape demo reset call as an authenticated session. */
export async function postDemoReset(
  harness: TestHttpApp,
  session: AuthSessionCookies,
  path: string = ADMIN_DEMO_RESET_PATH,
): Promise<Response> {
  return rawDemoReset(harness, path, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    idempotencyKey: null,
  });
}

// ---------------------------------------------------------------------------
// M7-06 demo time travel (POST /api/v1/admin/demo/time). Pinned contract:
// admin + DEMO_MODE=true only, CSRF-protected, UUID Idempotency-Key required
// (endpoint "admin.demo.time"), body {action:"advance",hours?,days?} |
// {action:"reset"}, 200 { data: { now, offset_ms, affected } }. The offset is
// persisted in app_settings under demo_clock_offset_ms (see src/lib/clock.ts);
// readDemoClockOffsetMs reads that row directly so tests can prove a request
// left the persisted offset unchanged without trusting any clock cache.
// ---------------------------------------------------------------------------

export const DEMO_TIME_PATH = "/api/v1/admin/demo/time";
export const DEMO_CLOCK_OFFSET_KEY = "demo_clock_offset_ms";

export type DemoTimeAffected = {
  listings_expired: number;
  offers_expired: number;
  orders_auto_cancelled: number;
  orders_auto_confirmed: number;
  escrow_released: number;
};

export type DemoTimeData = {
  now: number;
  offset_ms: number;
  affected: DemoTimeAffected;
};

export type DemoTimeBody = { data: DemoTimeData };

/** Read the persisted demo clock offset straight from app_settings (missing = 0). */
export function readDemoClockOffsetMs(client: DbClient): number {
  const row = client.db
    .select({ valueJson: appSettings.valueJson })
    .from(appSettings)
    .where(eq(appSettings.key, DEMO_CLOCK_OFFSET_KEY))
    .get();
  if (row === undefined) {
    return 0;
  }
  const parsed: unknown = JSON.parse(row.valueJson);
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid demo clock offset in app_settings: ${row.valueJson}`);
  }
  return parsed;
}

export type DemoTimeRequestOptions = {
  cookies?: Record<string, string | undefined>;
  cookie?: string;
  csrf?: string;
  /** Undefined omits the header; null generates a fresh UUID key. */
  idempotencyKey?: string | null;
  headers?: Record<string, string>;
  json?: unknown;
  raw?: string;
};

/** POST demo time travel with full control over cookies/CSRF/idempotency/body. */
export async function rawDemoTime(
  harness: TestHttpApp,
  options: DemoTimeRequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.idempotencyKey === null) {
    headers["Idempotency-Key"] = harness.crypto.randomUuid();
  } else if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  const requestOptions: RequestOptions = {
    method: "POST",
    headers,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.cookies === undefined ? {} : { cookies: options.cookies }),
    ...(options.csrf === undefined ? {} : { csrf: options.csrf }),
    ...(options.json === undefined ? {} : { json: options.json }),
    ...(options.raw === undefined ? {} : { raw: options.raw }),
  };
  return request(harness.app, DEMO_TIME_PATH, requestOptions);
}

/**
 * Standard authenticated demo-time call. A fresh UUID key is generated unless a
 * string key is passed (replay tests pass the same key twice).
 */
export async function postDemoTime(
  harness: TestHttpApp,
  session: AuthSessionCookies,
  json: unknown,
  idempotencyKey: string | null = null,
): Promise<Response> {
  return rawDemoTime(harness, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    json,
    idempotencyKey,
  });
}

/** Anonymous JSON POST carrying a fresh anon CSRF cookie/header pair. */
export async function anonCsrfPost(
  harness: TestHttpApp,
  path: string,
  json: unknown,
): Promise<Response> {
  harness.rateLimiter.reset();
  const csrf = await fetchCsrf(harness.app);
  return request(harness.app, path, {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json,
  });
}

// ---------------------------------------------------------------------------
// M7-07 one-click demo login (POST /api/v1/demo/login/:accountKey). Pinned
// contract: Anon + DEMO_MODE=true only (DEMO_DISABLED 404 otherwise, checked
// before key validity), CSRF required, LOGIN rate limit, no body and no
// Idempotency-Key required. Success is 200 { data: <toApiUser shape> } with
// the souk_session + refreshed csrf cookies; a presented valid session is
// rotated (deleted) on issuance. The frozen test clock would otherwise
// exhaust the 5/min per-IP LOGIN window, so the convenience helper resets
// the limiter (the one allowed test double); the rate-limit burst test uses
// rawDemoLogin without resets between attempts.
// ---------------------------------------------------------------------------

export const DEMO_LOGIN_ACCOUNTS = {
  admin: "admin@souk.ma",
  amina: "amina@souk.ma",
  youssef: "youssef@souk.ma",
  salma: "salma@souk.ma",
  karim: "karim@souk.ma",
  fatima: "fatima@souk.ma",
  mehdi: "mehdi@souk.ma",
  nadia: "nadia@souk.ma",
} as const;

export type DemoAccountKey = keyof typeof DEMO_LOGIN_ACCOUNTS;

export type DemoLoginUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  email_verified: boolean;
  kyc_status: string;
};

export type DemoLoginBody = { data: DemoLoginUser };

export function demoLoginPath(accountKey: string): string {
  return `/api/v1/demo/login/${encodeURIComponent(accountKey)}`;
}

/**
 * Seed the full demo dataset on a fresh harness through the real reset
 * endpoint (bootstrap factory admin is a precondition only, wiped by the
 * reset). Returns the exact reset counts.
 */
export async function seedDemoDataset(harness: TestHttpApp): Promise<DemoResetBody> {
  const bootstrapAdmin = createAdmin(harness.client, {
    email: "demo-bootstrap-admin@example.com",
  });
  const bootstrapSession = createAuthSession(harness, bootstrapAdmin);
  const response = await postDemoReset(harness, bootstrapSession);
  if (response.status !== 200) {
    throw new Error(`Demo seed reset returned ${response.status}, expected 200`);
  }
  return (await response.json()) as DemoResetBody;
}

export type DemoLoginRequestOptions = {
  cookies?: Record<string, string | undefined>;
  cookie?: string;
  csrf?: string;
  json?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** Reset the rate limiter first (the allowed test double). Default false. */
  resetLimiter?: boolean;
};

/** POST a demo login with full control over cookies/CSRF/body for authz tests. */
export async function rawDemoLogin(
  harness: TestHttpApp,
  accountKey: string,
  options: DemoLoginRequestOptions = {},
): Promise<Response> {
  if (options.resetLimiter === true) {
    harness.rateLimiter.reset();
  }
  const requestOptions: RequestOptions = {
    method: "POST",
    headers: { ...(options.headers ?? {}) },
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.cookies === undefined ? {} : { cookies: options.cookies }),
    ...(options.csrf === undefined ? {} : { csrf: options.csrf }),
    ...(options.json === undefined ? {} : { json: options.json }),
    ...(options.raw === undefined ? {} : { raw: options.raw }),
  };
  return request(harness.app, demoLoginPath(accountKey), requestOptions);
}

/** Anonymous demo-login response: fresh rate-limit window, anon CSRF, `{}` body. */
export async function demoLoginResponse(
  harness: TestHttpApp,
  accountKey: string,
): Promise<Response> {
  harness.rateLimiter.reset();
  const csrf = await fetchCsrf(harness.app);
  return rawDemoLogin(harness, accountKey, {
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
    json: {},
  });
}
