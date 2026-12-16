import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import {
  createOrderService,
  type OrderDetail,
  type OrderViewer,
} from "../../services/order.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { ErrorPage } from "../../views/layout.js";
import { OrderCancelPage, OrderDetailPage, OrderListPage } from "../../views/orders.js";
import { currentUser } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type OrderPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

const PAGE_SIZE = 50;

const FLASH_MESSAGES: Record<string, string> = {
  expedition: "Commande expédiée.",
  reception: "Réception confirmée.",
  annulation: "Commande annulée.",
  avisPubli: "Avis publié. Merci pour votre retour.",
};

type RenderOptions = {
  flashMessage: string | null;
  errorMessage: string | null;
  status?: ContentfulStatusCode;
};

type OrderLookup =
  | { ok: true; order: OrderDetail }
  | { ok: false; response: Response | Promise<Response> };

function flashMessage(c: Context): string | null {
  const key = c.req.query("statut");
  return key === undefined ? null : (FLASH_MESSAGES[key] ?? null);
}

function viewerOf(user: AuthUser): OrderViewer {
  return { id: user.id, role: user.role };
}

export function registerOrderPages(app: Hono, deps: OrderPagesDeps): void {
  const { config, client, clock, crypto } = deps;
  const orders = createOrderService({ client, clock, crypto });
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });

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

  function renderLookupError(c: Context, user: AuthUser, error: ReturnType<typeof appError>) {
    if (error.code === "FORBIDDEN") {
      return renderError(
        c,
        user,
        "Accès refusé",
        "Vous n'avez pas accès à cette commande.",
        ERROR_HTTP_STATUS.FORBIDDEN,
      );
    }
    return renderError(
      c,
      user,
      "Commande introuvable",
      "Cette commande n'existe pas.",
      ERROR_HTTP_STATUS.NOT_FOUND,
    );
  }

  function loadOrder(c: Context, user: AuthUser, orderId: string): OrderLookup {
    try {
      return { ok: true, order: orders.get(viewerOf(user), orderId) };
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return { ok: false, response: renderLookupError(c, user, error) };
    }
  }

  function renderList(c: Context, user: AuthUser, role: "buyer" | "seller") {
    const rows = orders.list(viewerOf(user), { role, page: 1, limit: PAGE_SIZE }).data;
    return c.html(
      <OrderListPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        role={role}
        rows={rows}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  }

  function renderDetail(c: Context, user: AuthUser, order: OrderDetail, options: RenderOptions) {
    const isBuyer = order.buyer_id === user.id;
    const isSeller = order.seller_id === user.id;
    const now = clock.now();
    const page = (
      <OrderDetailPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        order={order}
        canShip={isSeller && order.status === "funded" && now < order.ship_by_at}
        canConfirm={isBuyer && order.status === "shipped"}
        canCancel={isBuyer && order.status === "funded"}
        canDispute={
          isBuyer &&
          order.status === "delivered" &&
          order.dispute === null &&
          order.dispute_window_ends_at !== null &&
          now < order.dispute_window_ends_at
        }
        canReview={
          isBuyer &&
          (order.status === "completed" || order.status === "split") &&
          order.review === null
        }
        csrfToken={formToken(c)}
        shipKey={randomUUID()}
        confirmKey={randomUUID()}
        flashMessage={options.flashMessage}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderDetailAfterError(
    c: Context,
    user: AuthUser,
    orderId: string,
    error: ReturnType<typeof appError>,
  ) {
    const lookup = loadOrder(c, user, orderId);
    if (!lookup.ok) {
      return lookup.response;
    }
    return renderDetail(c, user, lookup.order, {
      flashMessage: null,
      errorMessage: error.message,
      status: ERROR_HTTP_STATUS[error.code],
    });
  }

  function renderCancel(
    c: Context,
    user: AuthUser,
    order: OrderDetail,
    options: { errorMessage: string | null; status?: ContentfulStatusCode },
  ) {
    if (order.buyer_id !== user.id) {
      return renderError(
        c,
        user,
        "Accès refusé",
        "Seul l'acheteur peut annuler cette commande.",
        ERROR_HTTP_STATUS.FORBIDDEN,
      );
    }
    const page = (
      <OrderCancelPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        order={order}
        canConfirm={order.status === "funded"}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  app.get("/commandes", requirePageAuth(), (c) => renderList(c, currentUser(c), "buyer"));

  app.get("/vendre/commandes", requirePageAuth(), (c) => renderList(c, currentUser(c), "seller"));

  app.get("/commandes/:id", requirePageAuth(), (c) => {
    const user = currentUser(c);
    const lookup = loadOrder(c, user, c.req.param("id"));
    if (!lookup.ok) {
      return lookup.response;
    }
    return renderDetail(c, user, lookup.order, {
      flashMessage: flashMessage(c),
      errorMessage: null,
    });
  });

  app.post(
    "/commandes/:id/expedier",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.order.ship" }),
    async (c) => {
      const user = currentUser(c);
      const orderId = c.req.param("id");
      const lookup = loadOrder(c, user, orderId);
      if (!lookup.ok) {
        return lookup.response;
      }

      try {
        const body = await readForm(c);
        const carrier = formValue(body, "carrier").trim();
        const trackingNumber = formValue(body, "tracking_number").trim();
        if (carrier === "" || carrier.length > 80) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "Le transporteur est requis (80 caractères maximum).",
          );
        }
        if (trackingNumber === "" || trackingNumber.length > 120) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "Le numéro de suivi est requis (120 caractères maximum).",
          );
        }
        orders.ship(viewerOf(user), orderId, { carrier, trackingNumber });
        return c.redirect(`/commandes/${orderId}?statut=expedition`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderDetailAfterError(c, user, orderId, error);
      }
    },
  );

  app.post(
    "/commandes/:id/confirmer",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.order.confirm" }),
    (c) => {
      const user = currentUser(c);
      const orderId = c.req.param("id");
      const lookup = loadOrder(c, user, orderId);
      if (!lookup.ok) {
        return lookup.response;
      }

      try {
        orders.confirmDelivery(viewerOf(user), orderId);
        return c.redirect(`/commandes/${orderId}?statut=reception`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderDetailAfterError(c, user, orderId, error);
      }
    },
  );

  app.get("/commandes/:id/annuler", requirePageAuth(), (c) => {
    const user = currentUser(c);
    const lookup = loadOrder(c, user, c.req.param("id"));
    if (!lookup.ok) {
      return lookup.response;
    }
    return renderCancel(c, user, lookup.order, { errorMessage: null });
  });

  app.post(
    "/commandes/:id/annuler",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.order.cancel" }),
    (c) => {
      const user = currentUser(c);
      const orderId = c.req.param("id");
      const lookup = loadOrder(c, user, orderId);
      if (!lookup.ok) {
        return lookup.response;
      }

      try {
        orders.cancel(viewerOf(user), orderId);
        return c.redirect(`/commandes/${orderId}?statut=annulation`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        const current = loadOrder(c, user, orderId);
        if (!current.ok) {
          return current.response;
        }
        return renderCancel(c, user, current.order, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );
}
