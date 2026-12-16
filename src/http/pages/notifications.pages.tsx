import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { ErrorPage } from "../../views/layout.js";
import { NotificationsPage } from "../../views/notifications.js";
import { currentUser } from "../middleware/authz.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type NotificationsPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
};

const PAGE_SIZE = 20;

function parsePage(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return 1;
  }
  const page = Number.parseInt(raw, 10);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

function buildHref(unreadOnly: boolean, page: number): string {
  const search = new URLSearchParams();
  if (unreadOnly) {
    search.set("unread", "true");
  }
  search.set("page", String(page));
  return `/notifications?${search.toString()}`;
}

export function registerNotificationsPages(app: Hono, deps: NotificationsPagesDeps): void {
  const { config, client, clock } = deps;
  const notifications = createNotificationService({ client, clock });
  const wallet = createWalletService(client, clock);

  function loginHref(c: Context): string {
    return `/connexion?next=${encodeURIComponent(c.req.path)}`;
  }

  function requirePageAuth(): MiddlewareHandler {
    return async (c, next) => {
      if (c.get("user") === null) {
        return c.redirect(loginHref(c), 303);
      }
      await next();
    };
  }

  function renderError(
    c: Context,
    user: AuthUser,
    title: string,
    message: string,
    status: ContentfulStatusCode,
  ) {
    return c.html(
      <ErrorPage
        title={title}
        message={message}
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
      status,
    );
  }

  app.get("/notifications", requirePageAuth(), (c) => {
    const user = currentUser(c);
    const unreadOnly = c.req.query("unread") === "true";
    const page = parsePage(c.req.query("page"));
    const result = notifications.list(user.id, {
      ...(unreadOnly ? { unread: true } : {}),
      page,
      limit: PAGE_SIZE,
    });
    const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
    return c.html(
      <NotificationsPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        navCounts={navCountsFor(notifications, user.id)}
        rows={result.data}
        unreadOnly={unreadOnly}
        previousHref={page > 1 ? buildHref(unreadOnly, page - 1) : null}
        nextHref={page < totalPages ? buildHref(unreadOnly, page + 1) : null}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.post("/notifications/tout-lire", requirePageAuth(), (c) => {
    const user = currentUser(c);
    notifications.markAllRead(user.id);
    return c.redirect("/notifications", 303);
  });

  app.post("/notifications/:id/lire", requirePageAuth(), async (c) => {
    const user = currentUser(c);
    try {
      const body = await readForm(c);
      const unreadOnly = formValue(body, "unread") === "true";
      notifications.markRead(user.id, c.req.param("id") ?? "");
      return c.redirect(unreadOnly ? "/notifications?unread=true" : "/notifications", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      if (error.code === "FORBIDDEN") {
        return renderError(
          c,
          user,
          "Accès refusé",
          "Vous n'avez pas accès à cette notification.",
          ERROR_HTTP_STATUS.FORBIDDEN,
        );
      }
      if (error.code === "NOT_FOUND") {
        return renderError(
          c,
          user,
          "Notification introuvable",
          "Cette notification n'existe pas.",
          ERROR_HTTP_STATUS.NOT_FOUND,
        );
      }
      return renderError(
        c,
        user,
        "Notification impossible",
        error.message,
        ERROR_HTTP_STATUS[error.code],
      );
    }
  });
}
