import type { Hono, MiddlewareHandler } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import { createDemoService } from "../../services/demo.service.js";
import type { EmailTokenService } from "../../services/email-token.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { DemoTimeSchema, decodeInput } from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type DemoRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  emailTokens: EmailTokenService;
};

export function registerDemoRoutes(app: Hono, deps: DemoRouteDeps): void {
  const { config, client, clock, crypto, emailTokens } = deps;
  const demo = createDemoService({ client, config, clock, crypto, emailTokens });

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
}
