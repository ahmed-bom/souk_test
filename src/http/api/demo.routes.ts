import type { Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthService } from "../../services/auth.service.js";
import { createDemoService } from "../../services/demo.service.js";
import type { EmailTokenService } from "../../services/email-token.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { SESSION_COOKIE } from "../middleware/session.js";
import { DemoTimeSchema, decodeInput } from "../validators.js";
import { readJsonBody, setCsrfCookie, setSessionCookie, toApiUser } from "./helpers.js";

export type DemoRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  emailTokens: EmailTokenService;
  auth: AuthService;
  rateLimiter: RateLimiter;
};

export function registerDemoRoutes(app: Hono, deps: DemoRouteDeps): void {
  const { config, client, clock, crypto, emailTokens, auth, rateLimiter } = deps;
  const demo = createDemoService({ client, config, clock, crypto, emailTokens, auth });

  const demoModeGuard: MiddlewareHandler = async (_c, next) => {
    if (!config.demoMode) {
      throw appError("DEMO_DISABLED");
    }
    await next();
  };
  const idempotency = idempotencyMiddleware({ client, clock, endpoint: "admin.demo.reset" });
  const timeIdempotency = idempotencyMiddleware({
    client,
    clock,
    endpoint: "admin.demo.time",
    ttlNow: () => clock.realNow(),
  });
  const handler = (c: Parameters<MiddlewareHandler>[0]) => c.json({ data: demo.resetDemo() });
  const loginRateLimit = rateLimitMiddleware({ action: "LOGIN", limiter: rateLimiter, config });

  app.post(
    "/api/v1/admin/demo/reset",
    requireAuth(),
    requireAdmin(),
    demoModeGuard,
    idempotency,
    handler,
  );
  app.post(
    "/api/v1/demo/reset",
    requireAuth(),
    requireAdmin(),
    demoModeGuard,
    idempotency,
    handler,
  );
  app.post(
    "/api/v1/admin/demo/time",
    requireAuth(),
    requireAdmin(),
    demoModeGuard,
    timeIdempotency,
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(DemoTimeSchema, await readJsonBody(c));
      return c.json({ data: demo.timeTravel(user.id, input) });
    },
  );
  app.post("/api/v1/demo/login/:accountKey", demoModeGuard, loginRateLimit, async (c) => {
    const session = demo.loginDemoAccount(c.req.param("accountKey"), {
      previousSessionToken: getCookie(c, SESSION_COOKIE) ?? null,
      userAgent: c.req.header("user-agent") ?? null,
    });
    setSessionCookie(c, config, session.token);
    setCsrfCookie(c, config, session.csrfToken);
    return c.json({ data: toApiUser(session.user) });
  });
}
