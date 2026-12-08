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
import {
  CounterOfferSchema,
  CreateOfferSchema,
  decodeInput,
  OFFERS_DEFAULT_LIMIT,
  OFFERS_DEFAULT_PAGE,
  OfferListQuerySchema,
} from "../validators.js";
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
  const buyNowLimit = rateLimitMiddleware({
    action: "BUY_NOW",
    limiter: rateLimiter,
    config,
  });

  app.post(
    "/api/v1/listings/:id/buy-now",
    requireAuth(),
    requireKyc(),
    buyNowLimit,
    idempotencyMiddleware({ client, clock, endpoint: "listings.buy_now" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { order: offers.buyNow(user.id, c.req.param("id")) } }, 201);
    },
  );

  app.get("/api/v1/offers", requireAuth(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(OfferListQuerySchema, c.req.query());
    return c.json(
      offers.list(user, {
        ...(query.role === undefined ? {} : { role: query.role }),
        ...(query.status === undefined ? {} : { status: query.status }),
        page: query.page ?? OFFERS_DEFAULT_PAGE,
        limit: query.limit ?? OFFERS_DEFAULT_LIMIT,
      }),
    );
  });

  app.get("/api/v1/offers/:id", requireAuth(), (c) => {
    const user = currentUser(c);
    return c.json({ data: { offer: offers.get(user, c.req.param("id")) } });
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

  app.post(
    "/api/v1/offers/:id/withdraw",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.withdraw" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: offers.withdraw(user.id, c.req.param("id")) });
    },
  );

  app.post(
    "/api/v1/offers/:id/reject",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.reject" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: offers.reject(user.id, c.req.param("id")) });
    },
  );

  app.post(
    "/api/v1/offers/:id/accept",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.accept" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { order: offers.accept(user.id, c.req.param("id")) } }, 201);
    },
  );

  app.post(
    "/api/v1/offers/:id/counter",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.counter" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(CounterOfferSchema, await readJsonBody(c));
      return c.json(
        {
          data: {
            offer: offers.counter(user.id, c.req.param("id"), { amountAm: input.amount_am }),
          },
        },
        201,
      );
    },
  );

  app.post(
    "/api/v1/offers/:id/counter-accept",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.counter_accept" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { order: offers.acceptCounter(user.id, c.req.param("id")) } }, 201);
    },
  );

  app.post(
    "/api/v1/offers/:id/counter-reject",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "offers.counter_reject" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: offers.rejectCounter(user.id, c.req.param("id")) });
    },
  );
}
