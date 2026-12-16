import { randomUUID } from "node:crypto";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "./config.js";
import type { DbClient } from "./db/client.js";
import { appError } from "./domain/errors.js";
import { registerAdminDashboardRoutes } from "./http/api/admin-dashboard.routes.js";
import { registerAdminLedgerRoutes } from "./http/api/admin-ledger.routes.js";
import { registerAdminLogsRoutes } from "./http/api/admin-logs.routes.js";
import { registerAdminUsersRoutes } from "./http/api/admin-users.routes.js";
import { registerAuthRoutes } from "./http/api/auth.routes.js";
import { registerCategoryRoutes } from "./http/api/categories.routes.js";
import { registerDemoRoutes } from "./http/api/demo.routes.js";
import { registerDisputeRoutes } from "./http/api/disputes.routes.js";
import { registerKycRoutes } from "./http/api/kyc.routes.js";
import { registerListingRoutes } from "./http/api/listings.routes.js";
import { registerNotificationRoutes } from "./http/api/notifications.routes.js";
import { registerOfferRoutes } from "./http/api/offers.routes.js";
import { registerOrderRoutes } from "./http/api/orders.routes.js";
import { registerWalletRoutes } from "./http/api/wallet.routes.js";
import { csrfMiddleware } from "./http/middleware/csrf.js";
import { toHttpError } from "./http/middleware/error-handler.js";
import { sessionMiddleware } from "./http/middleware/session.js";
import { registerAccountPages } from "./http/pages/account.pages.js";
import { registerAdminPages } from "./http/pages/admin.pages.js";
import { registerAuthPages } from "./http/pages/auth.pages.js";
import { registerDemoPages } from "./http/pages/demo.pages.js";
import { registerDisputePages } from "./http/pages/disputes.pages.js";
import { registerKycPages } from "./http/pages/kyc.pages.js";
import { registerLegalPages } from "./http/pages/legal.pages.js";
import { registerListingPages } from "./http/pages/listings.pages.js";
import { registerNotificationsPages } from "./http/pages/notifications.pages.js";
import { registerOfferPages } from "./http/pages/offers.pages.js";
import { registerOrderPages } from "./http/pages/orders.pages.js";
import { registerSellerPages } from "./http/pages/seller.pages.js";
import { registerWalletPages } from "./http/pages/wallet.pages.js";
import { type Clock, createClock } from "./lib/clock.js";
import { type Crypto, createCrypto } from "./lib/crypto.js";
import { createLogger } from "./lib/logger.js";
import { createRateLimiter, type RateLimiter } from "./lib/rate-limit.js";
import { type AuthService, createAuthService } from "./services/auth.service.js";
import { createEmailTokenService, type EmailTokenService } from "./services/email-token.service.js";
import { createKycService, type KycService } from "./services/kyc.service.js";
import {
  createListingSweepTasks,
  createOrderSweepTasks,
  runSweep,
} from "./services/sweep.service.js";
import { createWalletService } from "./services/wallet.service.js";

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; " +
  "script-src 'self'; style-src 'self'";

const SECURITY_HEADERS = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
} as const;

const HSTS = "max-age=31536000; includeSubDomains";

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
  }
}

export type CreateAppOptions = {
  config: Config;
  client: DbClient;
  clock?: Clock;
  crypto?: Crypto;
  rateLimiter?: RateLimiter;
  auth?: AuthService;
  emailTokens?: EmailTokenService;
  kyc?: KycService;
};

function applyResponseHeaders(c: Context, config: Config, requestId: string): void {
  c.header("X-Request-ID", requestId);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    c.header(name, value);
  }
  if (config.nodeEnv === "production") {
    c.header("Strict-Transport-Security", HSTS);
  }
}

export function createApp(options: CreateAppOptions): Hono {
  const { config, client } = options;
  const app = new Hono();
  const logger = createLogger(config);
  const clock = options.clock ?? createClock(client);
  const crypto = options.crypto ?? createCrypto();
  const rateLimiter = options.rateLimiter ?? createRateLimiter(() => clock.now());
  const auth = options.auth ?? createAuthService({ client, crypto, clock, config });
  const emailTokens =
    options.emailTokens ?? createEmailTokenService({ client, crypto, clock, config, auth });
  const kyc = options.kyc ?? createKycService({ client, clock, config, crypto });
  const wallet = createWalletService(client, clock, crypto);

  app.use("*", async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    applyResponseHeaders(c, config, requestId);

    const startedAt = Date.now();
    await next();

    logger.info("request", {
      request_id: requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Date.now() - startedAt,
    });
  });

  app.use("*", sessionMiddleware(auth));
  app.use("*", csrfMiddleware({ config, crypto }));

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", (c) => {
    try {
      client.sqlite.prepare("SELECT 1").get();
      return c.json({ status: "ready" });
    } catch (error) {
      const mapped = toHttpError(error, c.get("requestId"));
      return c.json(mapped.body, 503);
    }
  });

  const sweepTasks = [
    ...createListingSweepTasks(client, crypto),
    ...createOrderSweepTasks(client, crypto),
  ];
  app.use("*", async (_c, next) => {
    runSweep(client, clock, sweepTasks);
    await next();
  });

  registerAuthRoutes(app, { config, client, auth, emailTokens, rateLimiter });
  registerKycRoutes(app, { config, kyc, rateLimiter });
  registerWalletRoutes(app, { config, client, clock, crypto, rateLimiter });
  registerCategoryRoutes(app, { client });
  registerListingRoutes(app, { config, client, clock, crypto, rateLimiter });
  registerOfferRoutes(app, { config, client, clock, crypto, rateLimiter });
  registerOrderRoutes(app, { client, clock, crypto });
  registerDisputeRoutes(app, { client, clock, crypto });
  registerNotificationRoutes(app, { client, clock });
  registerAdminDashboardRoutes(app, { client });
  registerAdminLedgerRoutes(app, { client });
  registerAdminLogsRoutes(app, { client });
  registerAdminUsersRoutes(app, { config, client, clock, crypto });
  registerDemoRoutes(app, { config, client, clock, crypto, emailTokens, auth, rateLimiter });

  registerAuthPages(app, { config, auth, emailTokens, rateLimiter, clock, client });
  registerKycPages(app, { config, kyc, rateLimiter, clock, client });
  registerAccountPages(app, { config, kyc, client, clock });
  registerListingPages(app, { config, client, clock });
  registerOfferPages(app, { config, client, clock, crypto, rateLimiter });

  registerOrderPages(app, { config, client, clock, crypto });
  registerDisputePages(app, { config, client, clock, crypto });
  registerSellerPages(app, { config, client, clock, rateLimiter });
  registerAdminPages(app, { config, kyc, client, clock, crypto });
  registerDemoPages(app, { config, client, clock, crypto, auth, emailTokens, rateLimiter });
  registerWalletPages(app, { config, wallet, rateLimiter, client, clock });
  registerNotificationsPages(app, { config, client, clock });
  registerLegalPages(app, { config, clock, client });

  app.use(
    "/assets/*",
    serveStatic({
      root: "./public",
      rewriteRequestPath: (requestPath) => requestPath.replace(/^\/assets/, ""),
      onFound: (_path, c) => {
        if (c.res.status === 200) {
          c.header("Cache-Control", "public, max-age=3600");
        }
      },
    }),
  );

  app.notFound((c) => {
    const requestId = c.get("requestId");
    applyResponseHeaders(c, config, requestId);
    const mapped = toHttpError(appError("NOT_FOUND"), requestId);
    return c.json(mapped.body, mapped.status as ContentfulStatusCode);
  });

  app.onError((error, c) => {
    const requestId = c.get("requestId") ?? randomUUID();
    applyResponseHeaders(c, config, requestId);
    const mapped = toHttpError(error, requestId);
    return c.json(mapped.body, mapped.status as ContentfulStatusCode);
  });

  return app;
}
