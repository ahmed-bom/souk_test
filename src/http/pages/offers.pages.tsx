import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import { FEE_AM } from "../../domain/fees.js";
import { parseAmount } from "../../domain/money.js";
import { OFFER_STATUS_LABELS, type OfferStatusLabel } from "../../domain/offer.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createListingService, type ListingDetail } from "../../services/listing.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import {
  createOfferService,
  type OfferDetail,
  type OfferListItem,
  type OfferViewer,
} from "../../services/offer.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { ErrorPage } from "../../views/layout.js";
import {
  type BuyerOfferRow,
  BuyerOffersPage,
  BuyNowPage,
  CounterOfferPage,
  CounterResponsePage,
  OfferDetailPage,
  OfferFormPage,
  OfferKycNoticePage,
  type OfferPreview,
  type SellerOfferRow,
  SellerOffersPage,
} from "../../views/offers.js";
import { currentUser } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type OfferPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  rateLimiter: RateLimiter;
};

const BUYER_FLASH_MESSAGES: Record<string, string> = {
  offre: "Offre envoyée",
  retrait: "Offre retirée",
  "contre-refusee": "Contre-offre refusée",
};

const SELLER_FLASH_MESSAGES: Record<string, string> = {
  refusee: "Offre refusée",
  contre: "Contre-offre envoyée",
};

const PAGE_SIZE = 50;

type RenderStatus = {
  errorMessage: string | null;
  status?: ContentfulStatusCode;
};

function flashMessage(c: Context, messages: Record<string, string>): string | null {
  const key = c.req.query("statut");
  return key === undefined ? null : (messages[key] ?? null);
}

/**
 * Status filter for the offer lists. Uses the `status` query parameter: the
 * `statut` key is already the flash-message namespace above. Values are the
 * lowercase labels `offers.list` expects; unknown values mean "no filter".
 */
function offerStatusFilter(c: Context): OfferStatusLabel | "" {
  const raw = (c.req.query("status") ?? "").toLowerCase();
  return OFFER_STATUS_LABELS.some((status) => status === raw) ? (raw as OfferStatusLabel) : "";
}

function viewerOf(user: AuthUser): OfferViewer {
  return { id: user.id, role: user.role };
}

function amountInput(minor: number): string {
  const whole = Math.floor(minor / 100);
  const fraction = minor % 100;
  return fraction === 0 ? String(whole) : `${whole},${String(fraction).padStart(2, "0")}`;
}

function parseOfferAmount(raw: string): number {
  try {
    return parseAmount(raw);
  } catch {
    throw appError("VALIDATION_ERROR", undefined, "Montant de l'offre invalide.");
  }
}

function parseCounterAmount(raw: string): number {
  try {
    return parseAmount(raw);
  } catch {
    throw appError("VALIDATION_ERROR", undefined, "Montant de la contre-offre invalide.");
  }
}

function offerPreview(listing: ListingDetail, amountAm: number): OfferPreview {
  const feeAm = FEE_AM.offer;
  const holdAm = amountAm + listing.shipping_am;
  const totalAm = holdAm + feeAm;
  return {
    minimumAm: listing.min_offer_am,
    shippingAm: listing.shipping_am,
    feeAm,
    holdAm,
    totalAm,
    savingsAm: Math.max(0, listing.ask_am + listing.shipping_am + FEE_AM.buyNow - totalAm),
  };
}

export function registerOfferPages(app: Hono, deps: OfferPagesDeps): void {
  const { config, client, clock, crypto, rateLimiter } = deps;
  const offers = createOfferService({ client, clock, crypto });
  const listings = createListingService({ client, clock, config });
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });
  const offerCreateLimit = rateLimitMiddleware({
    action: "OFFER_CREATE",
    limiter: rateLimiter,
    config,
  });
  const buyNowLimit = rateLimitMiddleware({ action: "BUY_NOW", limiter: rateLimiter, config });
  const idempotency = (endpoint: string) => idempotencyMiddleware({ client, clock, endpoint });

  function loginHref(c: Context): string {
    return `/connexion?next=${encodeURIComponent(c.req.path)}`;
  }

  function renderKycNotice(c: Context, user: AuthUser, title: string) {
    return c.html(
      <OfferKycNoticePage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        title={title}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  }

  function kycEligible(user: AuthUser): boolean {
    return user.emailVerified && user.kycStatus === "APPROVED";
  }

  function requirePageAuth(): MiddlewareHandler {
    return async (c, next) => {
      if (c.get("user") === null) {
        return c.redirect(loginHref(c), 303);
      }
      await next();
    };
  }

  function requireKyc(title: string): MiddlewareHandler {
    return async (c, next) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect(loginHref(c), 303);
      }
      if (!kycEligible(user)) {
        return renderKycNotice(c, user, title);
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

  function renderListingNotFound(c: Context, user: AuthUser) {
    return renderError(
      c,
      user,
      "Annonce introuvable",
      "Cette annonce n'existe pas ou n'est plus disponible.",
      404,
    );
  }

  function loadListing(listingId: string): ListingDetail | null {
    try {
      return listings.getPublic(listingId);
    } catch (error) {
      if (isAppError(error) && error.code === "NOT_FOUND") {
        return null;
      }
      throw error;
    }
  }

  function renderOfferForm(
    c: Context,
    user: AuthUser,
    listing: ListingDetail,
    options: { amountAm: number; amountInput: string } & RenderStatus,
  ) {
    const page = (
      <OfferFormPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        listing={listing}
        amountInput={options.amountInput}
        preview={offerPreview(listing, options.amountAm)}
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

  function renderBuyNow(c: Context, user: AuthUser, listing: ListingDetail, options: RenderStatus) {
    const totalAm = listing.ask_am + listing.shipping_am + FEE_AM.buyNow;
    const page = (
      <BuyNowPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        listing={listing}
        totalAm={totalAm}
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

  function buyerRows(user: AuthUser, status: OfferStatusLabel | ""): BuyerOfferRow[] {
    const result = offers.list(viewerOf(user), {
      role: "buyer",
      ...(status === "" ? {} : { status }),
      page: 1,
      limit: PAGE_SIZE,
    });
    return result.data
      .filter((offer) => offer.kind === "buyer_offer")
      .map((offer) => ({
        offer,
        href: `/offres/${offer.counter_offer_id ?? offer.id}`,
      }));
  }

  function renderBuyerOffers(
    c: Context,
    user: AuthUser,
    options: {
      selectedStatus: OfferStatusLabel | "";
      flashMessage: string | null;
      errorMessage: string | null;
    } & {
      status?: ContentfulStatusCode;
    },
  ) {
    const page = (
      <BuyerOffersPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={buyerRows(user, options.selectedStatus)}
        selectedStatus={options.selectedStatus}
        flashMessage={options.flashMessage}
        errorMessage={options.errorMessage}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function sellerRows(user: AuthUser, status: OfferStatusLabel | ""): SellerOfferRow[] {
    const result = offers.list(viewerOf(user), {
      role: "seller",
      ...(status === "" ? {} : { status }),
      page: 1,
      limit: PAGE_SIZE,
    });
    return result.data.map((offer: OfferListItem) => ({
      offer,
      actionKey: randomUUID(),
    }));
  }

  function renderSellerOffers(
    c: Context,
    user: AuthUser,
    options: {
      selectedStatus: OfferStatusLabel | "";
      flashMessage: string | null;
      errorMessage: string | null;
    } & {
      status?: ContentfulStatusCode;
    },
  ) {
    const page = (
      <SellerOffersPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={sellerRows(user, options.selectedStatus)}
        selectedStatus={options.selectedStatus}
        csrfToken={formToken(c)}
        flashMessage={options.flashMessage}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderOfferLookupError(c: Context, user: AuthUser, error: ReturnType<typeof appError>) {
    if (error.code === "FORBIDDEN") {
      return renderError(
        c,
        user,
        "Accès refusé",
        "Vous n'avez pas accès à cette offre.",
        ERROR_HTTP_STATUS.FORBIDDEN,
      );
    }
    if (error.code === "NOT_FOUND") {
      return renderError(
        c,
        user,
        "Offre introuvable",
        "Cette offre n'existe pas.",
        ERROR_HTTP_STATUS.NOT_FOUND,
      );
    }
    return renderError(c, user, "Offre indisponible", error.message, ERROR_HTTP_STATUS[error.code]);
  }

  function renderOfferDetail(c: Context, user: AuthUser, offerId: string, options: RenderStatus) {
    try {
      const offer = offers.get(viewerOf(user), offerId);
      if (
        offer.kind === "seller_counter" &&
        offer.status === "pending" &&
        offer.buyer_id === user.id
      ) {
        const parent = offers.get(viewerOf(user), offer.parent_offer_id ?? "");
        const page = (
          <CounterResponsePage
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            offer={offer}
            originalAmountAm={parent.amount_am}
            csrfToken={formToken(c)}
            acceptKey={randomUUID()}
            rejectKey={randomUUID()}
            errorMessage={options.errorMessage}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />
        );
        return options.status === undefined ? c.html(page) : c.html(page, options.status);
      }

      const page = (
        <OfferDetailPage
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          offer={offer}
          isBuyer={offer.buyer_id === user.id}
          csrfToken={formToken(c)}
          withdrawKey={randomUUID()}
          errorMessage={options.errorMessage}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />
      );
      return options.status === undefined ? c.html(page) : c.html(page, options.status);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderOfferLookupError(c, user, error);
    }
  }

  function renderCounterForm(
    c: Context,
    user: AuthUser,
    offer: OfferDetail,
    listing: ListingDetail,
    options: { amountInput: string } & RenderStatus,
  ) {
    const page = (
      <CounterOfferPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        offer={offer}
        askingAm={listing.ask_am}
        amountInput={options.amountInput}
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

  type CounterContext =
    | { ok: true; offer: OfferDetail; listing: ListingDetail }
    | { ok: false; response: Response | Promise<Response> };

  function loadCounterContext(c: Context, user: AuthUser, offerId: string): CounterContext {
    let offer: OfferDetail;
    try {
      offer = offers.get(viewerOf(user), offerId);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return { ok: false, response: renderOfferLookupError(c, user, error) };
    }
    if (offer.seller_id !== user.id) {
      return {
        ok: false,
        response: renderError(
          c,
          user,
          "Accès refusé",
          "Vous n'avez pas accès à cette contre-offre.",
          ERROR_HTTP_STATUS.FORBIDDEN,
        ),
      };
    }
    if (offer.kind !== "buyer_offer" || offer.status !== "pending") {
      return {
        ok: false,
        response: renderError(
          c,
          user,
          "Contre-offre impossible",
          "Cette offre ne peut plus recevoir de contre-offre.",
          ERROR_HTTP_STATUS.CONFLICT,
        ),
      };
    }
    const listing = loadListing(offer.listing_id);
    if (listing === null) {
      return { ok: false, response: renderListingNotFound(c, user) };
    }
    return { ok: true, offer, listing };
  }

  app.get("/annonces/:id/offrir", requireKyc("Faire une offre"), (c) => {
    const user = currentUser(c);
    const listing = loadListing(c.req.param("id"));
    if (listing === null) {
      return renderListingNotFound(c, user);
    }
    return renderOfferForm(c, user, listing, {
      amountAm: listing.min_offer_am,
      amountInput: amountInput(listing.min_offer_am),
      errorMessage: null,
    });
  });

  app.post(
    "/annonces/:id/offrir",
    requireKyc("Faire une offre"),
    offerCreateLimit,
    idempotency("page.offer.create"),
    async (c) => {
      const user = currentUser(c);
      const listing = loadListing(c.req.param("id"));
      if (listing === null) {
        return renderListingNotFound(c, user);
      }

      let amountAm = listing.min_offer_am;
      let input = amountInput(amountAm);
      try {
        const body = await readForm(c);
        input = formValue(body, "amount_am");
        amountAm = parseOfferAmount(input);
        offers.create(user.id, listing.id, { amountAm });
        return c.redirect("/offres?statut=offre", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderOfferForm(c, user, listing, {
          amountAm,
          amountInput: input,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/annonces/:id/acheter", requireKyc("Acheter maintenant"), (c) => {
    const user = currentUser(c);
    const listing = loadListing(c.req.param("id"));
    if (listing === null) {
      return renderListingNotFound(c, user);
    }
    return renderBuyNow(c, user, listing, { errorMessage: null });
  });

  app.post(
    "/annonces/:id/acheter",
    requireKyc("Acheter maintenant"),
    buyNowLimit,
    idempotency("page.listing.buy_now"),
    (c) => {
      const user = currentUser(c);
      const listing = loadListing(c.req.param("id"));
      if (listing === null) {
        return renderListingNotFound(c, user);
      }
      try {
        const order = offers.buyNow(user.id, listing.id);
        return c.redirect(`/annonces/${order.listing_id}?statut=achat`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderBuyNow(c, user, listing, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/offres", requirePageAuth(), (c) => {
    const user = currentUser(c);
    return renderBuyerOffers(c, user, {
      selectedStatus: offerStatusFilter(c),
      flashMessage: flashMessage(c, BUYER_FLASH_MESSAGES),
      errorMessage: null,
    });
  });

  app.get("/offres/:id", requirePageAuth(), (c) => {
    const user = currentUser(c);
    return renderOfferDetail(c, user, c.req.param("id"), { errorMessage: null });
  });

  app.post("/offres/:id/retirer", requirePageAuth(), idempotency("page.offer.withdraw"), (c) => {
    const user = currentUser(c);
    const offerId = c.req.param("id");
    try {
      offers.withdraw(user.id, offerId);
      return c.redirect("/offres?statut=retrait", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderOfferDetail(c, user, offerId, {
        errorMessage: error.message,
        status: ERROR_HTTP_STATUS[error.code],
      });
    }
  });

  app.post(
    "/offres/:id/accepter",
    requirePageAuth(),
    idempotency("page.offer.counter_accept"),
    (c) => {
      const user = currentUser(c);
      const offerId = c.req.param("id");
      try {
        const order = offers.acceptCounter(user.id, offerId);
        return c.redirect(`/annonces/${order.listing_id}?statut=contre-acceptee`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderOfferDetail(c, user, offerId, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/offres/:id/refuser",
    requirePageAuth(),
    idempotency("page.offer.counter_reject"),
    (c) => {
      const user = currentUser(c);
      const offerId = c.req.param("id");
      try {
        offers.rejectCounter(user.id, offerId);
        return c.redirect("/offres?statut=contre-refusee", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderOfferDetail(c, user, offerId, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/vendre/offres", requireKyc("Offres reçues"), (c) => {
    const user = currentUser(c);
    return renderSellerOffers(c, user, {
      selectedStatus: offerStatusFilter(c),
      flashMessage: flashMessage(c, SELLER_FLASH_MESSAGES),
      errorMessage: null,
    });
  });

  app.post(
    "/vendre/offres/:id/accepter",
    requireKyc("Offres reçues"),
    idempotency("page.seller.offer_accept"),
    (c) => {
      const user = currentUser(c);
      try {
        const order = offers.accept(user.id, c.req.param("id"));
        return c.redirect(`/annonces/${order.listing_id}?statut=offre-acceptee`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderSellerOffers(c, user, {
          selectedStatus: "",
          flashMessage: null,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/vendre/offres/:id/refuser",
    requireKyc("Offres reçues"),
    idempotency("page.seller.offer_reject"),
    (c) => {
      const user = currentUser(c);
      try {
        offers.reject(user.id, c.req.param("id"));
        return c.redirect("/vendre/offres?statut=refusee", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderSellerOffers(c, user, {
          selectedStatus: "",
          flashMessage: null,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/vendre/offres/:id/contre", requireKyc("Contre-offre"), (c) => {
    const user = currentUser(c);
    const context = loadCounterContext(c, user, c.req.param("id"));
    if (!context.ok) {
      return context.response;
    }
    return renderCounterForm(c, user, context.offer, context.listing, {
      amountInput: "",
      errorMessage: null,
    });
  });

  app.post(
    "/vendre/offres/:id/contre",
    requireKyc("Contre-offre"),
    idempotency("page.seller.offer_counter"),
    async (c) => {
      const user = currentUser(c);
      const context = loadCounterContext(c, user, c.req.param("id"));
      if (!context.ok) {
        return context.response;
      }

      let input = "";
      try {
        const body = await readForm(c);
        input = formValue(body, "amount_am");
        const amountAm = parseCounterAmount(input);
        offers.counter(user.id, context.offer.id, { amountAm });
        return c.redirect("/vendre/offres?statut=contre", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderCounterForm(c, user, context.offer, context.listing, {
          amountInput: input,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );
}
