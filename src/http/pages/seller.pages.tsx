import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import { FEE_AM } from "../../domain/fees.js";
import { formatAm, fromMinor, parseAmount } from "../../domain/money.js";
import type { Clock } from "../../lib/clock.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createCategoryService } from "../../services/category.service.js";
import {
  createListingService,
  type ListingDetail,
  type ListingImageInput,
  type ListingRemovalQuote,
} from "../../services/listing.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { ErrorPage } from "../../views/layout.js";
import {
  type ListingFormValues,
  SellerCreatePage,
  type SellerDashboardStats,
  SellerEditPage,
  SellerKycNoticePage,
  type SellerListingRow,
  SellerListingsPage,
  SellerRemovalPage,
} from "../../views/seller.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { formToken, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type SellerPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  rateLimiter: RateLimiter;
};

type ParsedBody = Record<string, string | File | (string | File)[]>;

const DAY_MS = 86_400_000;
const DEFAULT_DURATION = 14;

const EMPTY_FORM_VALUES: ListingFormValues = {
  title: "",
  description: "",
  categoryId: "",
  condition: "",
  city: "",
  askAm: "",
  minOfferAm: "",
  shippingAm: "",
  priceDropEnabled: false,
  durationDays: DEFAULT_DURATION,
};

const FLASH_MESSAGES: Record<string, string> = {
  creation: `Annonce publiée avec succès. Frais de publication : ${formatAm(fromMinor(FEE_AM.listing))}.`,
  pause: "Annonce mise en pause.",
  reprise: "Annonce reprise.",
  retrait: "Annonce retirée avec succès.",
  "image-ajoutee": "Image ajoutée.",
  "image-supprimee": "Image supprimée.",
};

function flashMessage(c: Context): string | null {
  const key = c.req.query("statut");
  if (key === undefined) {
    return null;
  }
  return FLASH_MESSAGES[key] ?? null;
}

async function parseBodyAll(c: Context): Promise<ParsedBody> {
  try {
    return (await c.req.parseBody({ all: true })) as ParsedBody;
  } catch {
    throw appError("MALFORMED_REQUEST");
  }
}

function textValue(value: string | File | (string | File)[] | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === "string" ? first : "";
  }
  return "";
}

function fileValue(value: string | File | (string | File)[] | undefined): File | null {
  if (value instanceof File && value.size > 0) {
    return value;
  }
  if (Array.isArray(value)) {
    const first = value.find((entry) => entry instanceof File && entry.size > 0);
    return first instanceof File ? first : null;
  }
  return null;
}

function fileList(value: string | File | (string | File)[] | undefined): File[] {
  if (value instanceof File) {
    return value.size > 0 ? [value] : [];
  }
  if (Array.isArray(value)) {
    return value.filter((entry): entry is File => entry instanceof File && entry.size > 0);
  }
  return [];
}

function parseAm(raw: string): number {
  try {
    return parseAmount(raw);
  } catch {
    throw appError("VALIDATION_ERROR");
  }
}

function parseDuration(raw: string): number {
  return /^\d+$/.test(raw.trim()) ? Number.parseInt(raw, 10) : 0;
}

function rawFormValues(body: ParsedBody): ListingFormValues {
  const duration = parseDuration(textValue(body.duration_days));
  return {
    title: textValue(body.title),
    description: textValue(body.description),
    categoryId: textValue(body.category_id),
    condition: textValue(body.condition),
    city: textValue(body.city),
    askAm: textValue(body.ask_am),
    minOfferAm: textValue(body.min_offer_am),
    shippingAm: textValue(body.shipping_am),
    priceDropEnabled: textValue(body.price_drop_enabled) === "true",
    durationDays: duration === 0 ? DEFAULT_DURATION : duration,
  };
}

function minorToInput(minor: number): string {
  const whole = Math.floor(minor / 100);
  const fraction = minor % 100;
  return fraction === 0 ? String(whole) : `${whole},${String(fraction).padStart(2, "0")}`;
}

function editFormValues(listing: ListingDetail): ListingFormValues {
  const derived = Math.round((listing.expires_at - listing.created_at) / DAY_MS);
  const durationDays =
    derived === 7 || derived === 14 || derived === 30 ? derived : DEFAULT_DURATION;
  return {
    title: listing.title,
    description: listing.description,
    categoryId: listing.category.id,
    condition: listing.condition,
    city: listing.city,
    askAm: minorToInput(listing.ask_am),
    minOfferAm: minorToInput(listing.min_offer_am),
    shippingAm: minorToInput(listing.shipping_am),
    priceDropEnabled: listing.price_drop_enabled,
    durationDays,
  };
}

async function imageInput(file: File): Promise<ListingImageInput> {
  return {
    data: new Uint8Array(await file.arrayBuffer()),
    filename: file.name,
    mimeType: file.type,
  };
}

export function registerSellerPages(app: Hono, deps: SellerPagesDeps): void {
  const { config, client, clock, rateLimiter } = deps;
  const listings = createListingService({ client, clock, config });
  const categories = createCategoryService(client);
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });
  const uploadLimit = rateLimitMiddleware({ action: "UPLOAD", limiter: rateLimiter, config });
  const idempotency = (endpoint: string) => idempotencyMiddleware({ client, clock, endpoint });

  function renderKycNotice(c: Context, user: AuthUser) {
    return c.html(
      <SellerKycNoticePage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  }

  const sellerGate: MiddlewareHandler = async (c, next) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    if (user.kycStatus !== "APPROVED") {
      return renderKycNotice(c, user);
    }
    await next();
  };

  function renderList(
    c: Context,
    user: AuthUser,
    options: {
      flashMessage: string | null;
      errorMessage: string | null;
      dashboard: boolean;
      status?: ContentfulStatusCode;
    },
  ) {
    const sellerListings = listings.listForSeller(user.id);
    const rows: SellerListingRow[] = sellerListings.map((listing) => ({
      listing,
      actionKey: randomUUID(),
    }));
    // "Offres reçues" is the sum of the paid-offer counters on the seller's
    // listings. offers.list(role: "seller") cannot give this fixture total:
    // it counts offers-table rows (including SELLER_COUNTER rows) and the
    // seeded dashboard listings carry their paid offers only as offer_count.
    const stats: SellerDashboardStats | null = options.dashboard
      ? {
          activeCount: sellerListings.filter((listing) => listing.status === "ACTIVE").length,
          pausedCount: sellerListings.filter((listing) => listing.status === "PAUSED").length,
          soldCount: sellerListings.filter((listing) => listing.status === "SOLD").length,
          offersReceivedCount: sellerListings.reduce(
            (total, listing) => total + listing.offer_count,
            0,
          ),
        }
      : null;
    const page = (
      <SellerListingsPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        rows={rows}
        stats={stats}
        flashMessage={options.flashMessage}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderNotFound(c: Context, user: AuthUser) {
    return c.html(
      <ErrorPage
        title="Annonce introuvable"
        message="Cette annonce n'existe pas ou ne vous appartient pas."
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
      404,
    );
  }

  function renderListingError(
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

  function loadOwnedListing(userId: string, listingId: string): ListingDetail | undefined {
    return listings.listForSeller(userId).find((listing) => listing.id === listingId);
  }

  function renderCreate(
    c: Context,
    user: AuthUser,
    options: {
      values: ListingFormValues;
      errorMessage: string | null;
      status?: ContentfulStatusCode;
    },
  ) {
    const page = (
      <SellerCreatePage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        categories={categories.list()}
        values={options.values}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderEdit(
    c: Context,
    user: AuthUser,
    listing: ListingDetail,
    options: {
      values: ListingFormValues;
      successMessage: string | null;
      errorMessage: string | null;
      status?: ContentfulStatusCode;
    },
  ) {
    const deleteKeys: Record<string, string> = {};
    for (const image of listing.images) {
      deleteKeys[image.id] = randomUUID();
    }
    const page = (
      <SellerEditPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        categories={categories.list()}
        listing={listing}
        values={options.values}
        successMessage={options.successMessage}
        errorMessage={options.errorMessage}
        addImageKey={randomUUID()}
        deleteKeys={deleteKeys}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderRemoval(
    c: Context,
    user: AuthUser,
    listing: ListingDetail,
    quote: ListingRemovalQuote,
    options: {
      errorMessage: string | null;
      status?: ContentfulStatusCode;
    },
  ) {
    const page = (
      <SellerRemovalPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        idempotencyKey={randomUUID()}
        listing={listing}
        quote={quote}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function showListings(c: Context, dashboard: boolean) {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    return renderList(c, user, {
      flashMessage: flashMessage(c),
      errorMessage: null,
      dashboard,
    });
  }

  app.get("/vendre", sellerGate, (c) => showListings(c, true));
  app.get("/vendre/annonces", sellerGate, (c) => showListings(c, false));

  app.get("/vendre/annonces/nouvelle", sellerGate, (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    return renderCreate(c, user, { values: EMPTY_FORM_VALUES, errorMessage: null });
  });

  app.post(
    "/vendre/annonces/nouvelle",
    sellerGate,
    uploadLimit,
    idempotency("page.seller.create"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }

      let body: ParsedBody = {};
      try {
        body = await parseBodyAll(c);
        const values = rawFormValues(body);
        const images = await Promise.all(
          fileList(body.images).map(async (file) => imageInput(file)),
        );
        listings.create(user.id, {
          title: values.title,
          description: values.description,
          categoryId: values.categoryId,
          condition: values.condition,
          city: values.city,
          askAm: parseAm(values.askAm),
          minOfferAm: parseAm(values.minOfferAm),
          shippingAm: parseAm(values.shippingAm),
          priceDropEnabled: values.priceDropEnabled,
          durationDays: parseDuration(textValue(body.duration_days)),
          images,
        });
        return c.redirect("/vendre/annonces?statut=creation", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderCreate(c, user, {
          values: rawFormValues(body),
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/vendre/annonces/:id/modifier", sellerGate, (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    const listing = loadOwnedListing(user.id, c.req.param("id"));
    if (listing === undefined) {
      return renderNotFound(c, user);
    }
    if (listing.status !== "ACTIVE" && listing.status !== "PAUSED") {
      return renderListingError(
        c,
        user,
        "Modification impossible",
        "Cette annonce ne peut plus être modifiée.",
        ERROR_HTTP_STATUS.CONFLICT,
      );
    }
    return renderEdit(c, user, listing, {
      values: editFormValues(listing),
      successMessage: flashMessage(c),
      errorMessage: null,
    });
  });

  app.post(
    "/vendre/annonces/:id/modifier",
    sellerGate,
    idempotency("page.seller.update"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }
      const listing = loadOwnedListing(user.id, c.req.param("id"));
      if (listing === undefined) {
        return renderNotFound(c, user);
      }
      if (listing.status !== "ACTIVE" && listing.status !== "PAUSED") {
        return renderListingError(
          c,
          user,
          "Modification impossible",
          "Cette annonce ne peut plus être modifiée.",
          ERROR_HTTP_STATUS.CONFLICT,
        );
      }

      let body: Record<string, string | File> = {};
      try {
        body = await readForm(c);
        const values = rawFormValues(body);
        const result = listings.update(user.id, listing.id, {
          title: values.title,
          description: values.description,
          categoryId: values.categoryId,
          condition: values.condition,
          city: values.city,
          askAm: parseAm(values.askAm),
          minOfferAm: parseAm(values.minOfferAm),
          shippingAm: parseAm(values.shippingAm),
          priceDropEnabled: values.priceDropEnabled,
        });
        const message =
          result.fee_am === 0
            ? "Modification enregistrée sans frais (0,00 AM)."
            : `Modification enregistrée. Frais de modification : ${formatAm(fromMinor(result.fee_am))}.`;
        return renderEdit(c, user, result.listing, {
          values: editFormValues(result.listing),
          successMessage: message,
          errorMessage: null,
        });
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        const current = loadOwnedListing(user.id, listing.id) ?? listing;
        const values =
          Object.keys(body).length === 0 ? editFormValues(current) : rawFormValues(body);
        return renderEdit(c, user, current, {
          values,
          successMessage: null,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/vendre/annonces/:id/modifier/images",
    sellerGate,
    uploadLimit,
    idempotency("page.seller.add_image"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }
      const listing = loadOwnedListing(user.id, c.req.param("id"));
      if (listing === undefined) {
        return renderNotFound(c, user);
      }
      const editPath = `/vendre/annonces/${listing.id}/modifier`;
      try {
        const body = await parseBodyAll(c);
        const file = fileValue(body.image);
        if (file === null) {
          throw appError("VALIDATION_ERROR", undefined, "Veuillez choisir une image.");
        }
        const image = await imageInput(file);
        listings.addImage(user.id, listing.id, image);
        return c.redirect(`${editPath}?statut=image-ajoutee`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        const current = loadOwnedListing(user.id, listing.id) ?? listing;
        return renderEdit(c, user, current, {
          values: editFormValues(current),
          successMessage: null,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/vendre/annonces/:id/modifier/images/:imageId/supprimer",
    sellerGate,
    idempotency("page.seller.remove_image"),
    (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }
      const listing = loadOwnedListing(user.id, c.req.param("id"));
      if (listing === undefined) {
        return renderNotFound(c, user);
      }
      const editPath = `/vendre/annonces/${listing.id}/modifier`;
      try {
        listings.removeImage(user.id, listing.id, c.req.param("imageId"));
        return c.redirect(`${editPath}?statut=image-supprimee`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        const current = loadOwnedListing(user.id, listing.id) ?? listing;
        const message =
          error.code === "CONFLICT"
            ? "Impossible de supprimer la dernière image : au moins une image est requise."
            : error.message;
        return renderEdit(c, user, current, {
          values: editFormValues(current),
          successMessage: null,
          errorMessage: message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/vendre/annonces/:id/retirer", sellerGate, (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    const listing = loadOwnedListing(user.id, c.req.param("id"));
    if (listing === undefined) {
      return renderNotFound(c, user);
    }
    try {
      const quote = listings.getRemovalQuote(user.id, listing.id);
      return renderRemoval(c, user, listing, quote, { errorMessage: null });
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderListingError(
        c,
        user,
        "Retrait impossible",
        error.message,
        ERROR_HTTP_STATUS[error.code],
      );
    }
  });

  app.post("/vendre/annonces/:id/retirer", sellerGate, idempotency("page.seller.remove"), (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    const listing = loadOwnedListing(user.id, c.req.param("id"));
    if (listing === undefined) {
      return renderNotFound(c, user);
    }
    try {
      listings.remove(user.id, listing.id);
      return c.redirect("/vendre/annonces?statut=retrait", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      try {
        const current = loadOwnedListing(user.id, listing.id) ?? listing;
        const quote = listings.getRemovalQuote(user.id, listing.id);
        return renderRemoval(c, user, current, quote, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      } catch {
        return renderListingError(
          c,
          user,
          "Retrait impossible",
          error.message,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }
  });

  function transition(c: Context, action: "pause" | "resume") {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    try {
      if (action === "pause") {
        listings.pause(user.id, c.req.param("id") ?? "");
      } else {
        listings.resume(user.id, c.req.param("id") ?? "");
      }
      return c.redirect(`/vendre/annonces?statut=${action === "pause" ? "pause" : "reprise"}`, 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderList(c, user, {
        flashMessage: null,
        errorMessage: error.message,
        dashboard: false,
        status: ERROR_HTTP_STATUS[error.code],
      });
    }
  }

  app.post("/vendre/annonces/:id/pause", sellerGate, idempotency("page.seller.pause"), (c) =>
    transition(c, "pause"),
  );
  app.post("/vendre/annonces/:id/resume", sellerGate, idempotency("page.seller.resume"), (c) =>
    transition(c, "resume"),
  );
}
