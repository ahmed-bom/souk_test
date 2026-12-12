import type { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import { createNotificationService } from "../../services/notification.service.js";
import { currentUser, requireAuth } from "../middleware/authz.js";
import {
  decodeInput,
  NOTIFICATIONS_DEFAULT_LIMIT,
  NOTIFICATIONS_DEFAULT_PAGE,
  NotificationListQuerySchema,
} from "../validators.js";

export type NotificationRouteDeps = {
  client: DbClient;
  clock: Clock;
};

export function registerNotificationRoutes(app: Hono, deps: NotificationRouteDeps): void {
  const notifications = createNotificationService(deps);

  app.get("/api/v1/notifications", requireAuth(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(NotificationListQuerySchema, c.req.query());
    return c.json(
      notifications.list(user.id, {
        ...(query.unread === undefined ? {} : { unread: query.unread === "true" }),
        page: query.page ?? NOTIFICATIONS_DEFAULT_PAGE,
        limit: query.limit ?? NOTIFICATIONS_DEFAULT_LIMIT,
      }),
    );
  });

  app.post("/api/v1/notifications/read-all", requireAuth(), (c) => {
    const user = currentUser(c);
    return c.json({ data: notifications.markAllRead(user.id) });
  });

  app.post("/api/v1/notifications/:id/read", requireAuth(), (c) => {
    const user = currentUser(c);
    return c.json({ data: { notification: notifications.markRead(user.id, c.req.param("id")) } });
  });
}
