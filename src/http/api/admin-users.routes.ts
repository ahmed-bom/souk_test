import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import { createAdminUsersService } from "../../services/admin-users.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import {
  ADMIN_USERS_DEFAULT_LIMIT,
  ADMIN_USERS_DEFAULT_PAGE,
  AdminUsersQuerySchema,
  decodeInput,
  SuspendUserSchema,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";
import { toKycView } from "./kyc.routes.js";

export type AdminUsersRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

export function registerAdminUsersRoutes(app: Hono, deps: AdminUsersRouteDeps): void {
  const { client, clock } = deps;
  const adminUsers = createAdminUsersService(deps);

  app.get("/api/v1/admin/users", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(AdminUsersQuerySchema, c.req.query());
    return c.json(
      adminUsers.list(user.id, {
        ...(query.q === undefined ? {} : { q: query.q }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.kyc_status === undefined ? {} : { kycStatus: query.kyc_status }),
        page: query.page ?? ADMIN_USERS_DEFAULT_PAGE,
        limit: query.limit ?? ADMIN_USERS_DEFAULT_LIMIT,
      }),
    );
  });

  app.get("/api/v1/admin/users/:id", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const detail = adminUsers.getDetail(user.id, c.req.param("id"));
    return c.json({
      data: {
        user: detail.user,
        kyc_history: detail.kyc_history.map(toKycView),
        listings: detail.listings,
        offers: detail.offers,
        orders: detail.orders,
        wallet: detail.wallet,
        audit: detail.audit,
      },
    });
  });

  app.post(
    "/api/v1/admin/users/:id/suspend",
    requireAuth(),
    requireAdmin(),
    idempotencyMiddleware({ client, clock, endpoint: "admin.users.suspend" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(SuspendUserSchema, await readJsonBody(c));
      return c.json({
        data: { user: adminUsers.suspend(user.id, c.req.param("id"), input.reason) },
      });
    },
  );

  app.post(
    "/api/v1/admin/users/:id/unsuspend",
    requireAuth(),
    requireAdmin(),
    idempotencyMiddleware({ client, clock, endpoint: "admin.users.unsuspend" }),
    (c) => {
      const user = currentUser(c);
      return c.json({
        data: { user: adminUsers.unsuspend(user.id, c.req.param("id")) },
      });
    },
  );
}
