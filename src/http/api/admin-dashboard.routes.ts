import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import { createAdminDashboardService } from "../../services/admin-dashboard.service.js";
import { requireAdmin, requireAuth } from "../middleware/authz.js";

export type AdminDashboardRouteDeps = {
  client: DbClient;
};

export function registerAdminDashboardRoutes(app: Hono, deps: AdminDashboardRouteDeps): void {
  const dashboard = createAdminDashboardService(deps.client);

  app.get("/api/v1/admin/dashboard", requireAuth(), requireAdmin(), (c) => {
    return c.json({ data: dashboard.getStats() });
  });

  const readOnly = (): never => {
    throw appError("NOT_FOUND");
  };

  app.all("/api/v1/admin/dashboard", requireAuth(), requireAdmin(), readOnly);
}
