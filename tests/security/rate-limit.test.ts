import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import "../../src/app.js";
import type { Config } from "../../src/config.js";
import { type RateLimitAction, rateLimitMiddleware } from "../../src/http/middleware/rate-limit.js";
import { sessionMiddleware } from "../../src/http/middleware/session.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { createCrypto } from "../../src/lib/crypto.js";
import { createRateLimiter, type RateLimiter } from "../../src/lib/rate-limit.js";
import { type AuthService, createAuthService } from "../../src/services/auth.service.js";
import {
  type CreatedSession,
  createSession,
  createTestConfig,
  createTestDb,
  createUser,
  type UserRow,
} from "../helpers/index.js";

// M2-04 fixed contract (manager-defined):
// - `rateLimitMiddleware({ action, limiter, config })` keys every rule as
//   `${action}:${scope}:${value}` and checks the rules in RATE_LIMITS.
// - IP: trusted XFF first non-empty entry when config.trustProxy is true; otherwise the
//   direct remote address from c.env.incoming.socket.remoteAddress, else "unknown".
// - Email: trim+lowercase from a JSON or form/multipart `email` field; absent email skips
//   only the email rule. User: c.get("user")?.id, else the IP key.
// - The first denying rule returns 429 RATE_LIMITED with details {}, a request id
//   (context or UUID) echoed in X-Request-ID, and Retry-After in whole seconds >= 1.
// - Allowed requests reach the route. Sessions, the database, and the config are real.
//   Modules under test are real; only the clock is controlled.

const REAL_NOW = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
const FIXED_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_COOKIE = "souk_session";
const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 3_600;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type BodyKind = "json" | "form" | "multipart";

type SendOptions = {
  body?: BodyKind;
  email?: string;
  cookie?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
};

type RateLimitedExpectation = {
  maxRetryAfterSeconds: number;
  requestId?: string;
  forbidden?: readonly string[];
};

type SessionHarness = {
  config: Config;
  auth: AuthService;
  user: UserRow;
  session: CreatedSession;
  cleanup(): void;
};

const trackedHarnesses: SessionHarness[] = [];
let configSequence = 0;

afterEach(() => {
  for (const tracked of trackedHarnesses.splice(0)) {
    tracked.cleanup();
  }
});

function createConfig(trustProxy: boolean): Config {
  configSequence += 1;
  const root = path.join(tmpdir(), "souk-rate-limit-security", String(configSequence));
  return createTestConfig(path.join(root, "souk.db"), path.join(root, "uploads"), {
    TRUST_PROXY: trustProxy ? "true" : "false",
  });
}

function createSessionHarness(trustProxy = false): SessionHarness {
  const db = createTestDb();

  try {
    const config = createTestConfig(db.dbPath, path.join(db.dir, "uploads"), {
      TRUST_PROXY: trustProxy ? "true" : "false",
    });
    const clock: Clock = createClock(db.client, () => REAL_NOW);
    const auth = createAuthService({ client: db.client, crypto: createCrypto(), clock, config });
    const user = createUser(db.client);
    const session = createSession(db.client, user, { now: REAL_NOW });

    return {
      config,
      auth,
      user,
      session,
      cleanup() {
        db.cleanup();
      },
    };
  } catch (error) {
    db.cleanup();
    throw error;
  }
}

function sessionHarness(trustProxy = false): SessionHarness {
  const created = createSessionHarness(trustProxy);
  trackedHarnesses.push(created);
  return created;
}

type BuildAppOptions = {
  action: RateLimitAction;
  config: Config;
  limiter: RateLimiter;
  auth?: AuthService;
  requestId?: string | null;
};

function buildApp(options: BuildAppOptions): Hono {
  const requestId = options.requestId === undefined ? FIXED_REQUEST_ID : options.requestId;
  const app = new Hono();

  app.use("*", async (c, next) => {
    if (requestId !== null) {
      c.set("requestId", requestId);
    }
    await next();
  });

  if (options.auth !== undefined) {
    app.use("*", sessionMiddleware(options.auth));
  }

  app.use(
    "*",
    rateLimitMiddleware({
      action: options.action,
      limiter: options.limiter,
      config: options.config,
    }),
  );

  app.post("/limit", (c) => c.json({ ok: true }));
  return app;
}

async function send(app: Hono, options: SendOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.cookie !== undefined) {
    headers.set("cookie", options.cookie);
  }

  let body: string | FormData | undefined;
  const bodyKind = options.body ?? "json";
  if (bodyKind === "json") {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.email === undefined ? {} : { email: options.email });
  } else if (bodyKind === "form") {
    headers.set("content-type", "application/x-www-form-urlencoded");
    const form = new URLSearchParams();
    if (options.email !== undefined) {
      form.set("email", options.email);
    }
    body = form.toString();
  } else {
    const form = new FormData();
    if (options.email !== undefined) {
      form.set("email", options.email);
    }
    body = form;
  }

  const env =
    options.remoteAddress === undefined
      ? undefined
      : { incoming: { socket: { remoteAddress: options.remoteAddress } } };

  return app.request("/limit", { method: "POST", headers, body }, env);
}

async function expectAllowed(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
}

function requireHeader(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (value === null) {
    throw new Error(`Expected a ${name} response header`);
  }
  return value;
}

async function expectRateLimited(
  response: Response,
  expectation: RateLimitedExpectation,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(429);
  expect(requireHeader(response, "content-type")).toContain("application/json");

  const headerRequestId = requireHeader(response, "x-request-id");
  expect(headerRequestId).toMatch(UUID_RE);
  if (expectation.requestId !== undefined) {
    expect(headerRequestId).toBe(expectation.requestId);
  }

  const retryAfter = requireHeader(response, "retry-after");
  expect(retryAfter).toMatch(/^\d+$/);
  const retryAfterSeconds = Number(retryAfter);
  expect(Number.isSafeInteger(retryAfterSeconds)).toBe(true);
  expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
  expect(retryAfterSeconds).toBeLessThanOrEqual(expectation.maxRetryAfterSeconds);

  const raw = await response.text();
  for (const forbidden of expectation.forbidden ?? []) {
    expect(raw).not.toContain(forbidden);
  }

  const body = JSON.parse(raw) as ErrorEnvelope;
  expect(body.error.code).toBe("RATE_LIMITED");
  expect(body.error.message).toBe("Trop de requêtes. Veuillez réessayer plus tard.");
  expect(body.error.details).toEqual({});
  expect(body.error.request_id).toBe(headerRequestId);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message", "request_id"]);
  return body;
}

const USER_SCOPED_CASES = [
  { action: "OFFER_CREATE", limit: 10, windowSeconds: MINUTE_SECONDS },
  { action: "BUY_NOW", limit: 5, windowSeconds: MINUTE_SECONDS },
  { action: "WALLET_CONVERSION", limit: 10, windowSeconds: MINUTE_SECONDS },
  { action: "UPLOAD", limit: 20, windowSeconds: HOUR_SECONDS },
  { action: "DEMO_CONTROL", limit: 5, windowSeconds: HOUR_SECONDS },
] as const satisfies readonly {
  action: RateLimitAction;
  limit: number;
  windowSeconds: number;
}[];

describe("rate limit middleware", () => {
  it("returns a RATE_LIMITED 429 with a request id and Retry-After after five LOGIN attempts from one IP", async () => {
    const config = createConfig(false);
    const app = buildApp({
      action: "LOGIN",
      config,
      limiter: createRateLimiter(),
    });
    const remoteAddress = "203.0.113.10";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectAllowed(await send(app, { remoteAddress }));
    }

    const denied = await send(app, { remoteAddress });
    await expectRateLimited(denied, {
      maxRetryAfterSeconds: MINUTE_SECONDS,
      requestId: FIXED_REQUEST_ID,
    });
  });

  it("generates a UUID request id when the context has none", async () => {
    const config = createConfig(false);
    const app = buildApp({
      action: "REGISTER",
      config,
      limiter: createRateLimiter(),
      requestId: null,
    });
    const remoteAddress = "203.0.113.11";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expectAllowed(await send(app, { remoteAddress }));
    }

    // expectRateLimited asserts the UUID shape, the X-Request-ID header, and that the
    // body echoes it.
    await expectRateLimited(await send(app, { remoteAddress }), {
      maxRetryAfterSeconds: HOUR_SECONDS,
    });
  });

  it.each(["json", "form", "multipart"] as const)(
    "enforces the per-email LOGIN limit across trusted IPs from a %s body",
    async (bodyKind) => {
      const config = createConfig(true);
      const app = buildApp({
        action: "LOGIN",
        config,
        limiter: createRateLimiter(),
      });
      const variants = [" Victim@Example.COM ", "victim@example.com", "VICTIM@example.COM"];

      for (let attempt = 0; attempt < 10; attempt += 1) {
        await expectAllowed(
          await send(app, {
            body: bodyKind,
            email: variants[attempt % variants.length] ?? "victim@example.com",
            headers: { "x-forwarded-for": `198.51.100.${attempt + 1}` },
          }),
        );
      }

      await expectRateLimited(
        await send(app, {
          body: bodyKind,
          email: "  VICTIM@EXAMPLE.COM  ",
          headers: { "x-forwarded-for": "198.51.100.201" },
        }),
        {
          maxRetryAfterSeconds: MINUTE_SECONDS,
          requestId: FIXED_REQUEST_ID,
          forbidden: ["Victim@Example.COM", "victim@example.com"],
        },
      );
    },
  );

  it("still applies the IP rule when the LOGIN body has no email", async () => {
    const config = createConfig(true);
    const app = buildApp({
      action: "LOGIN",
      config,
      limiter: createRateLimiter(),
    });
    const headers = { "x-forwarded-for": "203.0.113.50" };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectAllowed(await send(app, { body: "json", headers }));
    }

    await expectRateLimited(await send(app, { body: "json", headers }), {
      maxRetryAfterSeconds: MINUTE_SECONDS,
      requestId: FIXED_REQUEST_ID,
    });
  });

  it("enforces REGISTER at three per hour per IP", async () => {
    const config = createConfig(false);
    const app = buildApp({
      action: "REGISTER",
      config,
      limiter: createRateLimiter(),
    });
    const remoteAddress = "203.0.113.20";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expectAllowed(await send(app, { remoteAddress }));
    }

    await expectRateLimited(await send(app, { remoteAddress }), {
      maxRetryAfterSeconds: HOUR_SECONDS,
      requestId: FIXED_REQUEST_ID,
    });
  });

  it("enforces FORGOT_PASSWORD per email at three per hour", async () => {
    const config = createConfig(true);
    const app = buildApp({
      action: "FORGOT_PASSWORD",
      config,
      limiter: createRateLimiter(),
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expectAllowed(
        await send(app, {
          body: "json",
          email: " Reset@Example.com ",
          headers: { "x-forwarded-for": `198.51.100.${attempt + 30}` },
        }),
      );
    }

    await expectRateLimited(
      await send(app, {
        body: "json",
        email: "reset@example.com",
        headers: { "x-forwarded-for": "198.51.100.40" },
      }),
      {
        maxRetryAfterSeconds: HOUR_SECONDS,
        requestId: FIXED_REQUEST_ID,
        forbidden: ["Reset@Example.com", "reset@example.com"],
      },
    );
  });

  it("enforces FORGOT_PASSWORD per IP at ten per hour", async () => {
    const config = createConfig(true);
    const app = buildApp({
      action: "FORGOT_PASSWORD",
      config,
      limiter: createRateLimiter(),
    });
    const headers = { "x-forwarded-for": "203.0.113.60" };

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expectAllowed(
        await send(app, {
          body: "json",
          email: `reset-${attempt}@example.com`,
          headers,
        }),
      );
    }

    await expectRateLimited(
      await send(app, { body: "json", email: "reset-fresh@example.com", headers }),
      {
        maxRetryAfterSeconds: HOUR_SECONDS,
        requestId: FIXED_REQUEST_ID,
      },
    );
  });

  it.each(USER_SCOPED_CASES)(
    "enforces $action at $limit per user",
    async ({ action, limit, windowSeconds }) => {
      const h = sessionHarness();
      const app = buildApp({
        action,
        config: h.config,
        limiter: createRateLimiter(),
        auth: h.auth,
      });
      const cookie = `${SESSION_COOKIE}=${h.session.token}`;

      for (let attempt = 0; attempt < limit; attempt += 1) {
        await expectAllowed(await send(app, { cookie }));
      }

      await expectRateLimited(await send(app, { cookie }), {
        maxRetryAfterSeconds: windowSeconds,
        requestId: FIXED_REQUEST_ID,
        forbidden: [h.session.token],
      });
    },
  );

  it("falls back to the IP key for user-scoped limits when unauthenticated", async () => {
    const h = sessionHarness(true);
    const app = buildApp({
      action: "OFFER_CREATE",
      config: h.config,
      limiter: createRateLimiter(),
      auth: h.auth,
    });
    const firstIp = { "x-forwarded-for": "198.51.100.10" };

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expectAllowed(await send(app, { headers: firstIp }));
    }

    await expectRateLimited(await send(app, { headers: firstIp }), {
      maxRetryAfterSeconds: MINUTE_SECONDS,
      requestId: FIXED_REQUEST_ID,
    });

    // A different IP is a different bucket, proving the fallback uses the IP semantics.
    await expectAllowed(await send(app, { headers: { "x-forwarded-for": "198.51.100.11" } }));
  });

  it("ignores X-Forwarded-For and uses the direct remote address when TRUST_PROXY=false", async () => {
    const config = createConfig(false);
    const app = buildApp({
      action: "LOGIN",
      config,
      limiter: createRateLimiter(),
    });
    const firstRemote = "10.0.0.1";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectAllowed(
        await send(app, {
          headers: { "x-forwarded-for": `203.0.113.${attempt + 1}` },
          remoteAddress: firstRemote,
        }),
      );
    }

    await expectRateLimited(
      await send(app, {
        headers: { "x-forwarded-for": "203.0.113.200" },
        remoteAddress: firstRemote,
      }),
      {
        maxRetryAfterSeconds: MINUTE_SECONDS,
        requestId: FIXED_REQUEST_ID,
      },
    );

    await expectAllowed(
      await send(app, {
        headers: { "x-forwarded-for": "203.0.113.200" },
        remoteAddress: "10.0.0.2",
      }),
    );
  });

  it("uses the first non-empty X-Forwarded-For entry and separates trusted IPs when TRUST_PROXY=true", async () => {
    const config = createConfig(true);
    const app = buildApp({
      action: "LOGIN",
      config,
      limiter: createRateLimiter(),
    });
    const remoteAddress = "10.0.0.1";

    // Six distinct trusted IPs do not share a bucket.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expectAllowed(
        await send(app, {
          headers: { "x-forwarded-for": `198.51.100.${attempt + 1}` },
          remoteAddress,
        }),
      );
    }

    // Different trailing hops keep the same first non-empty entry and share a bucket.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectAllowed(
        await send(app, {
          headers: { "x-forwarded-for": `203.0.113.7, 198.51.100.${attempt + 20}` },
          remoteAddress,
        }),
      );
    }

    // A leading empty entry is skipped; the first non-empty entry remains 203.0.113.7.
    await expectRateLimited(
      await send(app, {
        headers: { "x-forwarded-for": " , 203.0.113.7 , 198.51.100.99" },
        remoteAddress,
      }),
      {
        maxRetryAfterSeconds: MINUTE_SECONDS,
        requestId: FIXED_REQUEST_ID,
      },
    );

    // A different trusted IP is unaffected by the exhausted bucket.
    await expectAllowed(
      await send(app, {
        headers: { "x-forwarded-for": "203.0.113.8" },
        remoteAddress,
      }),
    );
  });

  it("keys each action separately", async () => {
    const config = createConfig(false);
    const limiter = createRateLimiter();
    const loginApp = buildApp({ action: "LOGIN", config, limiter });
    const registerApp = buildApp({ action: "REGISTER", config, limiter });
    const remoteAddress = "203.0.113.70";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectAllowed(await send(loginApp, { remoteAddress }));
    }
    await expectRateLimited(await send(loginApp, { remoteAddress }), {
      maxRetryAfterSeconds: MINUTE_SECONDS,
    });

    await expectAllowed(await send(registerApp, { remoteAddress }));
  });
});
