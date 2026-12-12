import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import { createAdminLogsService } from "../../services/admin-logs.service.js";
import { requireAdmin, requireAuth } from "../middleware/authz.js";
import {
  ADMIN_AUDIT_DEFAULT_LIMIT,
  ADMIN_AUDIT_DEFAULT_PAGE,
  ADMIN_OUTBOX_DEFAULT_LIMIT,
  ADMIN_OUTBOX_DEFAULT_PAGE,
  AdminAuditQuerySchema,
  AdminOutboxQuerySchema,
  decodeInput,
} from "../validators.js";

export type AdminLogsRouteDeps = {
  client: DbClient;
};

export function registerAdminLogsRoutes(app: Hono, deps: AdminLogsRouteDeps): void {
  const logs = createAdminLogsService(deps.client);

  app.get("/api/v1/admin/audit", requireAuth(), requireAdmin(), (c) => {
    const query = decodeInput(AdminAuditQuerySchema, c.req.query());
    return c.json(
      logs.listAudit({
        page: query.page ?? ADMIN_AUDIT_DEFAULT_PAGE,
        limit: query.limit ?? ADMIN_AUDIT_DEFAULT_LIMIT,
        ...(query.actor === undefined ? {} : { actor: query.actor }),
        ...(query.action === undefined ? {} : { action: query.action }),
        ...(query.entity_type === undefined ? {} : { entityType: query.entity_type }),
        ...(query.entity_id === undefined ? {} : { entityId: query.entity_id }),
      }),
    );
  });

  app.get("/api/v1/admin/outbox", requireAuth(), requireAdmin(), (c) => {
    const query = decodeInput(AdminOutboxQuerySchema, c.req.query());
    return c.json(
      logs.listOutbox({
        page: query.page ?? ADMIN_OUTBOX_DEFAULT_PAGE,
        limit: query.limit ?? ADMIN_OUTBOX_DEFAULT_LIMIT,
      }),
    );
  });

  const readOnly = (): never => {
    throw appError("NOT_FOUND");
  };

  app.all("/api/v1/admin/audit", requireAuth(), requireAdmin(), readOnly);
  app.all("/api/v1/admin/outbox", requireAuth(), requireAdmin(), readOnly);
}
