import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import { createAdminLedgerService } from "../../services/admin-ledger.service.js";
import { requireAdmin, requireAuth } from "../middleware/authz.js";
import {
  ADMIN_LEDGER_DEFAULT_LIMIT,
  ADMIN_LEDGER_DEFAULT_PAGE,
  AdminLedgerAccountsQuerySchema,
  AdminLedgerTransactionsQuerySchema,
  decodeInput,
} from "../validators.js";

export type AdminLedgerRouteDeps = {
  client: DbClient;
};

export function registerAdminLedgerRoutes(app: Hono, deps: AdminLedgerRouteDeps): void {
  const ledger = createAdminLedgerService(deps.client);
  const page = (value: number | undefined) => value ?? ADMIN_LEDGER_DEFAULT_PAGE;
  const limit = (value: number | undefined) => value ?? ADMIN_LEDGER_DEFAULT_LIMIT;

  app.get("/api/v1/admin/ledger/accounts", requireAuth(), requireAdmin(), (c) => {
    const query = decodeInput(AdminLedgerAccountsQuerySchema, c.req.query());
    return c.json(ledger.listAccounts({ page: page(query.page), limit: limit(query.limit) }));
  });

  app.get("/api/v1/admin/ledger/transactions", requireAuth(), requireAdmin(), (c) => {
    const query = decodeInput(AdminLedgerTransactionsQuerySchema, c.req.query());
    return c.json(
      ledger.listTransactions({
        page: page(query.page),
        limit: limit(query.limit),
        ...(query.type === undefined ? {} : { type: query.type }),
        ...(query.reference_type === undefined ? {} : { referenceType: query.reference_type }),
      }),
    );
  });

  app.get("/api/v1/admin/ledger/transactions/:id", requireAuth(), requireAdmin(), (c) => {
    return c.json({ data: ledger.getTransaction(c.req.param("id")) });
  });

  const readOnly = (): never => {
    throw appError("NOT_FOUND");
  };

  app.all("/api/v1/admin/ledger/accounts", requireAuth(), requireAdmin(), readOnly);
  app.all("/api/v1/admin/ledger/transactions", requireAuth(), requireAdmin(), readOnly);
  app.all("/api/v1/admin/ledger/transactions/:id", requireAuth(), requireAdmin(), readOnly);
}
