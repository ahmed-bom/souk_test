import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import { createOrderService } from "../../services/order.service.js";
import { createReviewService } from "../../services/review.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import {
  AdminOrderListQuerySchema,
  CancelOrderSchema,
  decodeInput,
  ORDERS_DEFAULT_LIMIT,
  ORDERS_DEFAULT_PAGE,
  OrderListQuerySchema,
  ReviewCreateSchema,
  ShipOrderSchema,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type OrderRouteDeps = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

export function registerOrderRoutes(app: Hono, deps: OrderRouteDeps): void {
  const { client, clock } = deps;
  const orders = createOrderService(deps);
  const reviewService = createReviewService(deps);

  app.get("/api/v1/orders", requireAuth(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(OrderListQuerySchema, c.req.query());
    return c.json(
      orders.list(user, {
        ...(query.role === undefined ? {} : { role: query.role }),
        ...(query.status === undefined ? {} : { status: query.status }),
        page: query.page ?? ORDERS_DEFAULT_PAGE,
        limit: query.limit ?? ORDERS_DEFAULT_LIMIT,
      }),
    );
  });

  app.get("/api/v1/orders/:id", requireAuth(), (c) => {
    const user = currentUser(c);
    return c.json({ data: { order: orders.get(user, c.req.param("id")) } });
  });

  app.post(
    "/api/v1/orders/:id/ship",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "orders.ship" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(ShipOrderSchema, await readJsonBody(c));
      return c.json({
        data: {
          order: orders.ship(user, c.req.param("id"), {
            carrier: input.carrier,
            trackingNumber: input.tracking_number,
          }),
        },
      });
    },
  );

  app.post(
    "/api/v1/orders/:id/confirm-delivery",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "orders.confirm_delivery" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { order: orders.confirmDelivery(user, c.req.param("id")) } });
    },
  );

  app.post(
    "/api/v1/orders/:id/cancel",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "orders.cancel" }),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { order: orders.cancel(user, c.req.param("id")) } });
    },
  );

  app.post(
    "/api/v1/orders/:id/review",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "orders.review" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(ReviewCreateSchema, await readJsonBody(c));
      return c.json(
        {
          data: {
            review: reviewService.create(user, c.req.param("id"), {
              rating: input.rating,
              comment: input.comment ?? null,
            }),
          },
        },
        201,
      );
    },
  );

  app.get("/api/v1/admin/orders", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(AdminOrderListQuerySchema, c.req.query());
    return c.json(
      orders.listAdmin(user, {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.q === undefined ? {} : { q: query.q }),
        page: query.page ?? ORDERS_DEFAULT_PAGE,
        limit: query.limit ?? ORDERS_DEFAULT_LIMIT,
      }),
    );
  });

  app.post(
    "/api/v1/admin/orders/:id/cancel",
    requireAuth(),
    requireAdmin(),
    idempotencyMiddleware({ client, clock, endpoint: "admin.orders.cancel" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(CancelOrderSchema, await readJsonBody(c));
      return c.json({
        data: { order: orders.cancelAdmin(user, c.req.param("id"), input.reason) },
      });
    },
  );
}
