import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import { createDisputeService } from "../../services/dispute.service.js";
import { currentUser, requireAdmin, requireAuth } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import {
  DISPUTES_DEFAULT_LIMIT,
  DISPUTES_DEFAULT_PAGE,
  DisputeCreateSchema,
  DisputeListQuerySchema,
  DisputeResolveSchema,
  decodeInput,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type DisputeRouteDeps = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

export function registerDisputeRoutes(app: Hono, deps: DisputeRouteDeps): void {
  const { client, clock } = deps;
  const disputes = createDisputeService(deps);

  app.post(
    "/api/v1/orders/:id/dispute",
    requireAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "orders.dispute" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(DisputeCreateSchema, await readJsonBody(c));
      return c.json(
        {
          data: {
            dispute: disputes.open(user, c.req.param("id"), {
              reason: input.reason,
              description: input.description,
            }),
          },
        },
        201,
      );
    },
  );

  app.get("/api/v1/disputes", requireAuth(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(DisputeListQuerySchema, c.req.query());
    return c.json(
      disputes.list(user, {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.role === undefined ? {} : { role: query.role }),
        page: query.page ?? DISPUTES_DEFAULT_PAGE,
        limit: query.limit ?? DISPUTES_DEFAULT_LIMIT,
      }),
    );
  });

  app.get("/api/v1/disputes/:id", requireAuth(), (c) => {
    const user = currentUser(c);
    return c.json({ data: { dispute: disputes.get(user, c.req.param("id")) } });
  });

  app.post(
    "/api/v1/admin/disputes/:id/resolve",
    requireAuth(),
    requireAdmin(),
    idempotencyMiddleware({ client, clock, endpoint: "admin.disputes.resolve" }),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(DisputeResolveSchema, await readJsonBody(c));
      return c.json({
        data: disputes.resolve(user, c.req.param("id"), {
          resolution: input.resolution,
          note: input.note,
        }),
      });
    },
  );
}
