import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import { createWalletService } from "../../services/wallet.service.js";
import { currentUser, requireAuth, requireKyc } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import {
  BuyAmSchema,
  decodeInput,
  SellAmSchema,
  TopUpSchema,
  WALLET_TRANSACTIONS_DEFAULT_LIMIT,
  WALLET_TRANSACTIONS_DEFAULT_PAGE,
  WalletTransactionsQuerySchema,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type WalletRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  rateLimiter: RateLimiter;
};

export function registerWalletRoutes(app: Hono, deps: WalletRouteDeps): void {
  const { config, client, clock, crypto, rateLimiter } = deps;
  const wallet = createWalletService(client, clock, crypto);
  const limit = rateLimitMiddleware({
    action: "WALLET_CONVERSION",
    limiter: rateLimiter,
    config,
  });
  const idempotency = (endpoint: string) => idempotencyMiddleware({ client, clock, endpoint });

  app.get("/api/v1/wallet", requireKyc(), (c) => {
    const user = currentUser(c);
    return c.json({ data: wallet.getSummary(user.id) });
  });

  app.get("/api/v1/wallet/transactions", requireAuth(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(WalletTransactionsQuerySchema, c.req.query());
    return c.json(
      wallet.listTransactions(user.id, {
        page: query.page ?? WALLET_TRANSACTIONS_DEFAULT_PAGE,
        limit: query.limit ?? WALLET_TRANSACTIONS_DEFAULT_LIMIT,
        ...(query.type === undefined ? {} : { type: query.type }),
      }),
    );
  });

  app.post(
    "/api/v1/wallet/topup",
    requireAuth(),
    requireKyc(),
    limit,
    idempotency("wallet.topup"),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(TopUpSchema, await readJsonBody(c));
      return c.json({ data: wallet.topUp(user.id, input.amount_mad) }, 201);
    },
  );

  app.post(
    "/api/v1/wallet/buy-am",
    requireAuth(),
    requireKyc(),
    limit,
    idempotency("wallet.buy_am"),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(BuyAmSchema, await readJsonBody(c));
      return c.json({ data: wallet.buyAm(user.id, input.amount_mad) }, 201);
    },
  );

  app.post(
    "/api/v1/wallet/sell-am",
    requireAuth(),
    requireKyc(),
    limit,
    idempotency("wallet.sell_am"),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(SellAmSchema, await readJsonBody(c));
      return c.json({ data: wallet.sellAm(user.id, input.amount_am) }, 201);
    },
  );
}
