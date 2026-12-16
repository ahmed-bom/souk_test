import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import {
  DISPUTE_REASONS,
  type DisputeReason,
  type DisputeResolution,
} from "../../domain/dispute.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { AuthUser } from "../../services/auth.service.js";
import {
  createDisputeService,
  type DisputeDto,
  type DisputeViewer,
} from "../../services/dispute.service.js";
import { createListingService } from "../../services/listing.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createOrderService, type OrderDetail } from "../../services/order.service.js";
import { createReviewService } from "../../services/review.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { DisputePage, OpenDisputePage, ReviewPage } from "../../views/disputes.js";
import { ErrorPage } from "../../views/layout.js";
import { currentUser } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type DisputePagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

const FLASH_MESSAGES: Record<string, string> = {
  disputeCreated: "Litige créé.",
  disputeResolved: "Litige résolu.",
};

const RESOLUTION_BY_VALUE: Record<string, DisputeResolution> = {
  remboursement: "refund",
  versement: "release",
  partage: "split",
};

const DESCRIPTION_MIN = 10;
const DESCRIPTION_MAX = 2_000;
const COMMENT_MAX = 500;

type RenderStatus = {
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

function viewerOf(user: AuthUser): DisputeViewer {
  return { id: user.id, role: user.role };
}

function isDisputeReason(value: string): value is DisputeReason {
  return (DISPUTE_REASONS as readonly string[]).includes(value);
}

export function registerDisputePages(app: Hono, deps: DisputePagesDeps): void {
  const { config, client, clock, crypto } = deps;
  const disputes = createDisputeService({ client, clock, crypto });
  const listings = createListingService({ client, clock, config });
  const orders = createOrderService({ client, clock, crypto });
  const reviews = createReviewService({ client, clock, crypto });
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

  function loadOrder(c: Context, user: AuthUser, orderId: string): OrderLookup {
    try {
      return { ok: true, order: orders.get(viewerOf(user), orderId) };
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      if (error.code === "FORBIDDEN") {
        return {
          ok: false,
          response: renderError(
            c,
            user,
            "Accès refusé",
            "Vous n'avez pas accès à cette commande.",
            ERROR_HTTP_STATUS.FORBIDDEN,
          ),
        };
      }
      return {
        ok: false,
        response: renderError(
          c,
          user,
          "Commande introuvable",
          "Cette commande n'existe pas.",
          ERROR_HTTP_STATUS.NOT_FOUND,
        ),
      };
    }
  }

  function openDisputeEligibility(
    c: Context,
    user: AuthUser,
    order: OrderDetail,
  ): Response | Promise<Response> | undefined {
    if (order.buyer_id !== user.id) {
      return renderError(
        c,
        user,
        "Accès refusé",
        "Seul l'acheteur de cette commande peut ouvrir un litige.",
        ERROR_HTTP_STATUS.FORBIDDEN,
      );
    }
    const windowOpen =
      order.dispute_window_ends_at !== null && clock.now() < order.dispute_window_ends_at;
    if (order.status !== "delivered" || order.dispute !== null || !windowOpen) {
      return renderError(
        c,
        user,
        "Litige impossible",
        "Cette commande ne peut pas recevoir de litige.",
        ERROR_HTTP_STATUS.CONFLICT,
      );
    }
    return undefined;
  }

  function reviewEligibility(
    c: Context,
    user: AuthUser,
    order: OrderDetail,
  ): Response | Promise<Response> | undefined {
    if (order.buyer_id !== user.id) {
      return renderError(
        c,
        user,
        "Accès refusé",
        "Seul l'acheteur de cette commande peut laisser un avis.",
        ERROR_HTTP_STATUS.FORBIDDEN,
      );
    }
    if (order.status !== "completed" && order.status !== "split") {
      return renderError(
        c,
        user,
        "Avis impossible",
        "Cette commande ne peut pas encore être évaluée.",
        ERROR_HTTP_STATUS.CONFLICT,
      );
    }
    if (order.review !== null) {
      return renderError(
        c,
        user,
        "Avis déjà publié",
        "Vous avez déjà laissé un avis pour cette commande.",
        ERROR_HTTP_STATUS.CONFLICT,
      );
    }
    return undefined;
  }

  function renderOpenDispute(
    c: Context,
    user: AuthUser,
    order: OrderDetail,
    options: { reasonValue: string; descriptionValue: string } & RenderStatus,
  ) {
    const page = (
      <OpenDisputePage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        order={order}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        reasonValue={options.reasonValue}
        descriptionValue={options.descriptionValue}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderDispute(
    c: Context,
    user: AuthUser,
    dispute: DisputeDto,
    options: {
      flashMessage: string | null;
      errorMessage?: string | null | undefined;
      resolutionValue?: string | undefined;
      noteValue?: string | undefined;
      status?: ContentfulStatusCode;
    },
  ) {
    const page = (
      <DisputePage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        dispute={dispute}
        canResolve={user.role === "ADMIN" && dispute.status === "open"}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        flashMessage={options.flashMessage}
        errorMessage={options.errorMessage ?? null}
        resolutionValue={options.resolutionValue}
        noteValue={options.noteValue}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderReview(
    c: Context,
    user: AuthUser,
    order: OrderDetail,
    options: { ratingValue: string; commentValue: string } & RenderStatus,
  ) {
    const sellerRating = listings.getSellerProfile(order.seller_id, 1, 1).data.rating;
    const page = (
      <ReviewPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        order={order}
        sellerRating={sellerRating}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        ratingValue={options.ratingValue}
        commentValue={options.commentValue}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  app.get("/commandes/:id/litige", requirePageAuth(), (c) => {
    const user = currentUser(c);
    const lookup = loadOrder(c, user, c.req.param("id"));
    if (!lookup.ok) {
      return lookup.response;
    }
    const refusal = openDisputeEligibility(c, user, lookup.order);
    if (refusal !== undefined) {
      return refusal;
    }
    return renderOpenDispute(c, user, lookup.order, {
      reasonValue: "",
      descriptionValue: "",
      errorMessage: null,
    });
  });

  app.post(
    "/commandes/:id/litige",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.dispute.open" }),
    async (c) => {
      const user = currentUser(c);
      const orderId = c.req.param("id");
      const lookup = loadOrder(c, user, orderId);
      if (!lookup.ok) {
        return lookup.response;
      }
      const refusal = openDisputeEligibility(c, user, lookup.order);
      if (refusal !== undefined) {
        return refusal;
      }

      let reason = "";
      let description = "";
      try {
        const body = await readForm(c);
        reason = formValue(body, "reason").trim();
        description = formValue(body, "description");
        if (!isDisputeReason(reason)) {
          throw appError("VALIDATION_ERROR", undefined, "Le motif sélectionné est invalide.");
        }
        const trimmed = description.trim();
        if (trimmed.length < DESCRIPTION_MIN || trimmed.length > DESCRIPTION_MAX) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "La description doit contenir entre 10 et 2 000 caractères.",
          );
        }
        const dispute = disputes.open(viewerOf(user), orderId, { reason, description: trimmed });
        return c.redirect(`/litiges/${dispute.id}?statut=disputeCreated`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        if (error.code === "VALIDATION_ERROR") {
          return renderOpenDispute(c, user, lookup.order, {
            reasonValue: reason,
            descriptionValue: description,
            errorMessage: error.message,
            status: ERROR_HTTP_STATUS.VALIDATION_ERROR,
          });
        }
        return renderError(
          c,
          user,
          "Litige impossible",
          error.message,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );

  app.get("/litiges/:id", requirePageAuth(), (c) => {
    const user = currentUser(c);
    let dispute: DisputeDto;
    try {
      dispute = disputes.get(viewerOf(user), c.req.param("id"));
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      if (error.code === "FORBIDDEN") {
        return renderError(
          c,
          user,
          "Accès refusé",
          "Vous n'avez pas accès à ce litige.",
          ERROR_HTTP_STATUS.FORBIDDEN,
        );
      }
      return renderError(
        c,
        user,
        "Litige introuvable",
        "Ce litige n'existe pas.",
        ERROR_HTTP_STATUS.NOT_FOUND,
      );
    }

    return renderDispute(c, user, dispute, { flashMessage: flashMessage(c) });
  });

  app.post(
    "/litiges/:id/resoudre",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.dispute.resolve" }),
    async (c) => {
      const user = currentUser(c);
      const disputeId = c.req.param("id");
      let resolutionValue = "";
      let noteValue = "";
      try {
        const body = await readForm(c);
        resolutionValue = formValue(body, "resolution").trim();
        noteValue = formValue(body, "note");
        const resolution = RESOLUTION_BY_VALUE[resolutionValue];
        if (resolution === undefined) {
          throw appError("VALIDATION_ERROR", undefined, "La décision sélectionnée est invalide.");
        }
        disputes.resolve(viewerOf(user), disputeId, {
          resolution,
          note: noteValue.trim(),
        });
        return c.redirect(`/litiges/${disputeId}?statut=disputeResolved`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        if (error.code === "VALIDATION_ERROR") {
          let fresh: DisputeDto | undefined;
          try {
            fresh = disputes.get(viewerOf(user), disputeId);
          } catch (fetchError) {
            if (!isAppError(fetchError)) {
              throw fetchError;
            }
          }
          if (fresh !== undefined) {
            return renderDispute(c, user, fresh, {
              flashMessage: null,
              errorMessage: error.message,
              resolutionValue,
              noteValue,
              status: ERROR_HTTP_STATUS.VALIDATION_ERROR,
            });
          }
        }
        return renderError(
          c,
          user,
          "Résolution impossible",
          error.message,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );

  app.get("/commandes/:id/avis", requirePageAuth(), (c) => {
    const user = currentUser(c);
    const lookup = loadOrder(c, user, c.req.param("id"));
    if (!lookup.ok) {
      return lookup.response;
    }
    const refusal = reviewEligibility(c, user, lookup.order);
    if (refusal !== undefined) {
      return refusal;
    }
    return renderReview(c, user, lookup.order, {
      ratingValue: "",
      commentValue: "",
      errorMessage: null,
    });
  });

  app.post(
    "/commandes/:id/avis",
    requirePageAuth(),
    idempotencyMiddleware({ client, clock, endpoint: "page.review.create" }),
    async (c) => {
      const user = currentUser(c);
      const orderId = c.req.param("id");
      const lookup = loadOrder(c, user, orderId);
      if (!lookup.ok) {
        return lookup.response;
      }
      const refusal = reviewEligibility(c, user, lookup.order);
      if (refusal !== undefined) {
        return refusal;
      }

      let ratingValue = "";
      let commentValue = "";
      try {
        const body = await readForm(c);
        ratingValue = formValue(body, "rating").trim();
        commentValue = formValue(body, "comment");
        if (!/^[1-5]$/.test(ratingValue)) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "La note doit être un nombre entier entre 1 et 5.",
          );
        }
        const comment = commentValue.trim();
        if (comment.length > COMMENT_MAX) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "Le commentaire doit contenir au maximum 500 caractères.",
          );
        }
        reviews.create(user, orderId, {
          rating: Number(ratingValue),
          comment: comment === "" ? null : comment,
        });
        return c.redirect(`/commandes/${orderId}?statut=avisPubli`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        if (error.code === "VALIDATION_ERROR") {
          return renderReview(c, user, lookup.order, {
            ratingValue,
            commentValue,
            errorMessage: error.message,
            status: ERROR_HTTP_STATUS.VALIDATION_ERROR,
          });
        }
        return renderError(
          c,
          user,
          "Avis impossible",
          error.message,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );
}
