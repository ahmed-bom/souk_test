import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { createOrderService } from "../../services/order.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import {
  AdminOrderListQuerySchema,
  decodeInput,
  ORDERS_DEFAULT_LIMIT,
  ORDERS_DEFAULT_PAGE,
  OrderListQuerySchema,
} from "../validators.js";

export type OrderRouteDeps = {
  client: DbClient;
};

export function registerOrderRoutes(app: Hono, deps: OrderRouteDeps): void {
  const orders = createOrderService({ client: deps.client });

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
}
