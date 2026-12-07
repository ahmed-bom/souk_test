import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { createCategoryService } from "../../services/category.service.js";
import { requireAdmin, requireAuth } from "../middleware/authz.js";
import { CreateCategorySchema, decodeInput, UpdateCategorySchema } from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type CategoryRouteDeps = {
  client: DbClient;
};

export function registerCategoryRoutes(app: Hono, deps: CategoryRouteDeps): void {
  const categories = createCategoryService(deps.client);

  app.get("/api/v1/categories", (c) => c.json({ data: categories.list() }));

  app.post("/api/v1/admin/categories", requireAuth(), requireAdmin(), async (c) => {
    const input = decodeInput(CreateCategorySchema, await readJsonBody(c));
    return c.json({ data: categories.create(input) }, 201);
  });

  app.patch("/api/v1/admin/categories/:id", requireAuth(), requireAdmin(), async (c) => {
    const input = decodeInput(UpdateCategorySchema, await readJsonBody(c));
    return c.json({ data: categories.update(c.req.param("id"), input) });
  });

  app.delete("/api/v1/admin/categories/:id", requireAuth(), requireAdmin(), (c) => {
    categories.remove(c.req.param("id"));
    return c.body(null, 204);
  });
}
