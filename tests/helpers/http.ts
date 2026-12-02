import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { createApp } from "../../src/app.js";
import type { Config } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type Crypto, createCrypto } from "../../src/lib/crypto.js";
import { createRateLimiter, type RateLimiter } from "../../src/lib/rate-limit.js";
import { createTestConfig, DEFAULT_TEST_REAL_NOW } from "./app.js";
import { assertOutsideRepositoryData, createTestDb } from "./db.js";
import { createSession, type UserRow } from "./factories.js";

export const SESSION_COOKIE = "souk_session";
export const CSRF_COOKIE = "csrf";
export const CSRF_HEADER = "X-CSRF-Token";
export const CSRF_FIELD = "csrf_token";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const CSRF_TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;

export type TestHttpApp = {
  app: Hono;
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  rateLimiter: RateLimiter;
  dbPath: string;
  dir: string;
  uploadDir: string;
  setRealNow(epochMs: number): void;
  advanceClockMs(deltaMs: number): void;
  cleanup(): void;
};

export type CreateTestHttpAppOptions = {
  realNow?: number;
  env?: Record<string, string | undefined>;
};

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

/**
 * Build the real Hono application against a temporary SQLite database and a temporary
 * upload root. The clock and the rate limiter are controlled by the test; every other
 * dependency is the real production implementation.
 */
export function createTestHttpApp(options: CreateTestHttpAppOptions = {}): TestHttpApp {
  const testDb = createTestDb();

  try {
    const uploadDir = path.join(testDb.dir, "uploads");
    assertOutsideRepositoryData(uploadDir);
    mkdirSync(uploadDir, { recursive: true });

    const config = createTestConfig(testDb.dbPath, uploadDir, options.env ?? {});
    if (path.resolve(config.databasePath) !== path.resolve(testDb.dbPath)) {
      throw new Error("Test config must point at the temporary test database");
    }

    let realNow = options.realNow ?? DEFAULT_TEST_REAL_NOW;
    assertSafeInteger(realNow, "realNow");

    const clock = createClock(testDb.client, () => realNow);
    const crypto = createCrypto();
    const rateLimiter = createRateLimiter(() => clock.now());

    // Built as a variable so the tests keep compiling before and after the optional
    // CreateAppOptions fields exist. The target contract ignores none of them.
    const appOptions = {
      config,
      client: testDb.client,
      clock,
      crypto,
      rateLimiter,
    };
    const app = createApp(appOptions);

    return {
      app,
      client: testDb.client,
      config,
      clock,
      crypto,
      rateLimiter,
      dbPath: testDb.dbPath,
      dir: testDb.dir,
      uploadDir,
      setRealNow(epochMs) {
        assertSafeInteger(epochMs, "realNow");
        realNow = epochMs;
      },
      advanceClockMs(deltaMs) {
        assertSafeInteger(deltaMs, "deltaMs");
        const next = realNow + deltaMs;
        assertSafeInteger(next, "realNow");
        realNow = next;
      },
      cleanup() {
        testDb.cleanup();
      },
    };
  } catch (error) {
    testDb.cleanup();
    throw error;
  }
}

export type ParsedSetCookie = {
  name: string;
  value: string;
  attributes: Map<string, string>;
};

export function parseSetCookie(header: string): ParsedSetCookie {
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

export function setCookies(response: Response): ParsedSetCookie[] {
  return response.headers.getSetCookie().map(parseSetCookie);
}

export function findSetCookie(response: Response, name: string): ParsedSetCookie | undefined {
  return setCookies(response).find((cookie) => cookie.name === name);
}

export function requireSetCookie(
  response: Response,
  name: string,
  context: string,
): ParsedSetCookie {
  const cookie = findSetCookie(response, name);
  if (cookie === undefined) {
    throw new Error(
      `${context}: expected a ${name} Set-Cookie header, got ${JSON.stringify(
        response.headers.getSetCookie(),
      )}`,
    );
  }
  return cookie;
}

export function cookieHeader(cookies: Record<string, string | undefined>): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (value !== undefined) {
      parts.push(`${name}=${value}`);
    }
  }
  return parts.join("; ");
}

export type RequestOptions = {
  method?: string;
  cookie?: string;
  cookies?: Record<string, string | undefined>;
  csrf?: string;
  json?: unknown;
  raw?: string;
  form?: FormData;
  urlencoded?: Record<string, string>;
  headers?: Record<string, string>;
  origin?: string;
  remoteAddress?: string;
};

export async function request(
  app: Hono,
  routePath: string,
  options: RequestOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers ?? {});

  if (options.cookie !== undefined) {
    headers.set("cookie", options.cookie);
  } else if (options.cookies !== undefined) {
    headers.set("cookie", cookieHeader(options.cookies));
  }
  if (options.csrf !== undefined) {
    headers.set(CSRF_HEADER, options.csrf);
  }
  if (options.origin !== undefined) {
    headers.set("origin", options.origin);
  }

  let body: string | FormData | undefined;
  if (options.form !== undefined) {
    body = options.form;
  } else if (options.urlencoded !== undefined) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    body = new URLSearchParams(options.urlencoded).toString();
  } else if (options.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.json);
  } else if (options.raw !== undefined) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    body = options.raw;
  }

  const method = options.method ?? (body === undefined ? "GET" : "POST");
  const env =
    options.remoteAddress === undefined
      ? undefined
      : { incoming: { socket: { remoteAddress: options.remoteAddress } } };

  return app.request(routePath, { method, headers, ...(body === undefined ? {} : { body }) }, env);
}

export type CsrfToken = {
  token: string;
  cookie: ParsedSetCookie;
  response: Response;
};

/**
 * Fetch a fresh CSRF token from the public endpoint. The helper throws on any response
 * other than the contracted 200 with a csrf_token string.
 */
export async function fetchCsrf(
  app: Hono,
  cookies?: Record<string, string | undefined>,
): Promise<CsrfToken> {
  const response =
    cookies === undefined
      ? await request(app, "/api/v1/csrf")
      : await request(app, "/api/v1/csrf", { cookies });
  if (response.status !== 200) {
    throw new Error(`GET /api/v1/csrf returned ${response.status}`);
  }

  const cookie = requireSetCookie(response, CSRF_COOKIE, "GET /api/v1/csrf");
  const body = (await response.json()) as { data?: { csrf_token?: unknown } };
  const token = body.data?.csrf_token;
  if (typeof token !== "string" || token === "") {
    throw new Error("GET /api/v1/csrf did not return a csrf_token string");
  }

  return { token, cookie, response };
}

export function tokenFromLink(link: string | null | undefined): string {
  if (link === null || link === undefined) {
    throw new Error("Expected an email token link");
  }

  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error(`Invalid email token link: ${link}`);
  }

  const token = url.searchParams.get("token");
  if (token === null || token === "") {
    throw new Error(`Email token link has no token: ${link}`);
  }
  return token;
}

export type AuthSessionCookies = {
  userId: string;
  sessionToken: string;
  csrfToken: string;
  cookie: string;
  cookies: Record<string, string>;
};

/**
 * Create a real session row for a factory user and return the cookies a browser would
 * send. The session CSRF token is bound to the session record.
 */
export function createAuthSession(h: TestHttpApp, user: UserRow | string): AuthSessionCookies {
  const now = h.clock.now();
  const session = createSession(h.client, user, {
    now,
    expiresAt: now + h.config.sessionTtlDays * DAY_MS,
  });
  const cookies = {
    [SESSION_COOKIE]: session.token,
    [CSRF_COOKIE]: session.csrfToken,
  };

  return {
    userId: typeof user === "string" ? user : user.id,
    sessionToken: session.token,
    csrfToken: session.csrfToken,
    cookie: cookieHeader(cookies),
    cookies,
  };
}
