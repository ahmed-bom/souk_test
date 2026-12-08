import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import { createOfferService } from "../../services/offer.service.js";
import { currentUser, requireAuth, requireKyc } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { CreateOfferSchema, decodeInput } from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type OfferRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  rateLimiter: RateLimiter;
};

export function registerOfferRoutes(app: Hono, deps: OfferRouteDeps): void {
  const { config, client, clock, crypto, rateLimiter } = deps;
  const offers = createOfferService({ client, clock, crypto });
  const createLimit = rateLimitMiddleware({
    action: "OFFER_CREATE",
    limiter: rateLimiter,
    config,
  });

  app.post(
    "/api/v1/listings/:id/offers",
    requireAuth(),
    requireKyc(),
    createLimit,
    idempotencyMiddleware({ client, clock, endpoint: "offers.create" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(CreateOfferSchema, await readJsonBody(c));
      return c.json(
        { data: offers.create(user.id, c.req.param("id"), { amountAm: input.amount_am }) },
        201,
      );
    },
  );
}
