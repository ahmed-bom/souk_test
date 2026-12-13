import path from "node:path";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, withTransaction } from "../db/client.js";
import {
  auditLog,
  categories,
  listingImages,
  listings,
  offers,
  orders,
  reviews,
  users,
} from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { FEE_AM, feeCreditAm, removalFeeAm } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import {
  applyPaidOfferPriceDrop,
  canAdminRemove,
  canEdit,
  canPause,
  canResume,
  canSellerRemove,
  LISTING_IMAGE_MAX,
  type ListingDuration,
  type ListingStatus,
  listingExpiresAt,
  validateListingDraft,
  validateListingEdit,
} from "../domain/listing.js";
import { MINOR_PER_AM } from "../domain/money.js";
import {
  listingPausedNotification,
  listingPublishedNotification,
  listingRemovedNotification,
  listingResumedNotification,
  offerRejectedNotification,
} from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import { type Crypto, createCrypto } from "../lib/crypto.js";
import { createFiles, type Files } from "../lib/files.js";
import { createLedgerService, InsufficientFundsError } from "./ledger.service.js";
import { notify } from "./notification.service.js";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const LISTING_MEDIA_PREFIX = "listings/";
const LISTING_FILE_PATTERN = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;

const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50] as const;

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

export type ListingSort = "newest" | "price_asc" | "price_desc";

export type ListingImageDto = {
  id: string;
  url: string;
  mime: string;
  size_bytes: number;
  sort_order: number;
};

export type ListingCategoryDto = {
  id: string;
  slug: string;
  name_fr: string;
};

export type ListingSellerDto = {
  id: string;
  name: string;
  rating: number | null;
  review_count: number;
  member_since: number;
};

export type ListingDetail = {
  id: string;
  seller_id: string;
  category: ListingCategoryDto;
  title: string;
  description: string;
  condition: string;
  city: string;
  ask_am: number;
  min_offer_am: number;
  shipping_am: number;
  initial_ask_am: number;
  offer_count: number;
  price_drop_enabled: boolean;
  price_drop_count: number;
  status: string;
  expires_at: number;
  created_at: number;
  images: ListingImageDto[];
  seller: ListingSellerDto;
};

export type ListingSummary = Omit<ListingDetail, "description" | "images" | "seller"> & {
  image: ListingImageDto | null;
  seller: { id: string; name: string };
};

export type ListingListPage = {
  data: ListingSummary[];
  page: number;
  limit: number;
  total: number;
};

export type SellerProfile = {
  data: {
    id: string;
    name: string;
    member_since: number;
    rating: number | null;
    review_count: number;
    active_listing_count: number;
    sold_count: number;
  };
  listings: ListingSummary[];
  page: number;
  limit: number;
  total: number;
};

export type ListingImageInput = {
  data: Uint8Array;
  /** Ignored: the stored filename and image type come from the bytes. */
  filename?: string;
  /** Ignored: the MIME type is detected from the bytes. */
  mimeType?: string;
};

export type ListingCreateInput = {
  title: string;
  description: string;
  categoryId: string;
  condition: string;
  city: string;
  askAm: number;
  minOfferAm: number;
  shippingAm: number;
  priceDropEnabled: boolean;
  durationDays: number;
  images: ListingImageInput[];
};

export type ListingCreateResult = {
  listing: ListingDetail;
  fee_am: number;
  transaction_id: string;
};

export type ListingUpdateInput = {
  title?: string;
  description?: string;
  city?: string;
  askAm?: number;
  minOfferAm?: number;
  shippingAm?: number;
  categoryId?: string;
  condition?: string;
  priceDropEnabled?: boolean;
};

export type ListingUpdateResult = {
  listing: ListingDetail;
  fee_am: number;
  transaction_id: string | null;
};

export type ListingRemovalResult = {
  fee_am: number;
  cancelled_offer_count: number;
  transaction_id: string;
};

export type ListingRemovalQuote = {
  fee_am: number;
  cancelled_offer_count: number;
};

export type ListingAdminRemovalResult = {
  listing: ListingDetail;
  cancelled_offer_count: number;
};

export type ListingSearchQuery = {
  q?: string;
  category?: string;
  condition?: string;
  city?: string;
  min?: number;
  max?: number;
  sort: ListingSort;
  page: number;
  limit: number;
};

export type AdminListingListQuery = {
  status?: ListingStatus;
  page: number;
  limit: number;
};

export type ListingPublicImage = {
  data: Uint8Array;
  mimeType: string;
};

export type ListingService = {
  create(sellerId: string, input: ListingCreateInput): ListingCreateResult;
  update(ownerId: string, listingId: string, input: ListingUpdateInput): ListingUpdateResult;
  applyPaidOffer(listingId: string): { ask_am: number; offer_count: number };
  pause(ownerId: string, listingId: string): ListingDetail;
  resume(ownerId: string, listingId: string): ListingDetail;
  getRemovalQuote(ownerId: string, listingId: string): ListingRemovalQuote;
  remove(ownerId: string, listingId: string): ListingRemovalResult;
  adminRemove(adminId: string, listingId: string, reason: string): ListingAdminRemovalResult;
  search(query: ListingSearchQuery): ListingListPage;
  listForAdmin(adminId: string, query: AdminListingListQuery): ListingListPage;
  getPublic(id: string): ListingDetail;
  getSellerProfile(sellerId: string, page: number, limit: number): SellerProfile;
  listForSeller(sellerId: string): ListingDetail[];
  addImage(ownerId: string, listingId: string, image: ListingImageInput): ListingImageDto;
  removeImage(ownerId: string, listingId: string, imageId: string): void;
  getPublicImage(fileName: string): ListingPublicImage;
};

export type CreateListingServiceOptions = {
  client: DbClient;
  clock: Clock;
  config: Config;
  crypto?: Crypto;
};

type ListingRow = typeof listings.$inferSelect;
type ListingImageRow = typeof listingImages.$inferSelect;
type CategoryRow = typeof categories.$inferSelect;
type UserRow = typeof users.$inferSelect;

type SellerReviewStats = {
  rating: number | null;
  review_count: number;
};

type DetectedImage = {
  mimeType: string;
  extension: "jpg" | "png" | "webp";
};

type SavedImage = DetectedImage & {
  bytes: Uint8Array;
};

function startsWith(data: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, index) => data[index] === byte);
}

function matchesAt(data: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((byte, index) => data[offset + index] === byte);
}

function detectImage(data: Uint8Array): DetectedImage | null {
  if (startsWith(data, JPEG_SIGNATURE)) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (startsWith(data, PNG_SIGNATURE)) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (startsWith(data, RIFF_SIGNATURE) && matchesAt(data, 8, WEBP_SIGNATURE)) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  return null;
}

function validateImage(input: ListingImageInput): SavedImage {
  const bytes = input.data;
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
    throw appError("VALIDATION_ERROR");
  }
  const detected = detectImage(bytes);
  if (detected === null) {
    throw appError("VALIDATION_ERROR");
  }
  return { bytes, ...detected };
}

function priceDropCount(initialAskAm: number, askAm: number): number {
  const dropped = initialAskAm - askAm;
  if (dropped <= 0) {
    return 0;
  }
  return Math.floor(dropped / MINOR_PER_AM);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function userAmAvailable(userId: string): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind: "USER_AM_AVAILABLE",
    currency: "AM",
  };
}

function userAmHeld(userId: string): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind: "USER_AM_HELD",
    currency: "AM",
  };
}

function translateInsufficientFunds<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      throw appError("INSUFFICIENT_FUNDS");
    }
    throw error;
  }
}

type PendingCancellation = {
  offerId: string;
  buyerId: string;
  amountAm: number;
  holdAm: number;
};

function toCategory(row: CategoryRow): ListingCategoryDto {
  return { id: row.id, slug: row.slug, name_fr: row.nameFr };
}

function toImage(row: ListingImageRow): ListingImageDto {
  return {
    id: row.id,
    url: `/media/${LISTING_MEDIA_PREFIX}${path.posix.basename(row.path)}`,
    mime: row.mime,
    size_bytes: row.sizeBytes,
    sort_order: row.sortOrder,
  };
}

function toDetail(
  listing: ListingRow,
  category: CategoryRow,
  seller: UserRow,
  images: ListingImageRow[],
  stats: SellerReviewStats,
): ListingDetail {
  return {
    id: listing.id,
    seller_id: listing.sellerId,
    category: toCategory(category),
    title: listing.title,
    description: listing.description,
    condition: listing.condition,
    city: listing.city,
    ask_am: listing.askAm,
    min_offer_am: listing.minOfferAm,
    shipping_am: listing.shippingAm,
    initial_ask_am: listing.initialAskAm,
    offer_count: listing.offerCount,
    price_drop_enabled: listing.priceDropEnabled === 1,
    price_drop_count: priceDropCount(listing.initialAskAm, listing.askAm),
    status: listing.status,
    expires_at: listing.expiresAt,
    created_at: listing.createdAt,
    images: images.map(toImage),
    seller: {
      id: seller.id,
      name: seller.name,
      rating: stats.rating,
      review_count: stats.review_count,
      member_since: seller.createdAt,
    },
  };
}

function toSummary(
  listing: ListingRow,
  category: CategoryRow,
  seller: UserRow,
  images: ListingImageRow[],
): ListingSummary {
  const firstImage = images[0];
  return {
    id: listing.id,
    seller_id: listing.sellerId,
    category: toCategory(category),
    title: listing.title,
    condition: listing.condition,
    city: listing.city,
    ask_am: listing.askAm,
    min_offer_am: listing.minOfferAm,
    shipping_am: listing.shippingAm,
    initial_ask_am: listing.initialAskAm,
    offer_count: listing.offerCount,
    price_drop_enabled: listing.priceDropEnabled === 1,
    price_drop_count: priceDropCount(listing.initialAskAm, listing.askAm),
    status: listing.status,
    expires_at: listing.expiresAt,
    created_at: listing.createdAt,
    image: firstImage === undefined ? null : toImage(firstImage),
    seller: { id: seller.id, name: seller.name },
  };
}

export function createListingService({
  client,
  clock,
  config,
  crypto = createCrypto(),
}: CreateListingServiceOptions): ListingService {
  const files: Files = createFiles(config.uploadDir);
  const ledger = createLedgerService(client);

  function reviewStats(sellerId: string): SellerReviewStats {
    // An aggregate without GROUP BY always returns exactly one row.
    const row = client.db
      .select({
        count: sql<number>`count(*)`,
        average: sql<number | null>`avg(${reviews.rating})`,
      })
      .from(reviews)
      .where(eq(reviews.sellerId, sellerId))
      .get() as { count: number; average: number | null };
    return { rating: row.average, review_count: row.count };
  }

  function imagesFor(listingId: string): ListingImageRow[] {
    return client.db
      .select()
      .from(listingImages)
      .where(eq(listingImages.listingId, listingId))
      .orderBy(asc(listingImages.sortOrder), asc(listingImages.id))
      .all();
  }

  function loadDetail(listingId: string): ListingDetail | undefined {
    const row = client.db
      .select({ listing: listings, category: categories, seller: users })
      .from(listings)
      .innerJoin(categories, eq(categories.id, listings.categoryId))
      .innerJoin(users, eq(users.id, listings.sellerId))
      .where(eq(listings.id, listingId))
      .get();
    if (row === undefined) {
      return undefined;
    }
    return toDetail(
      row.listing,
      row.category,
      row.seller,
      imagesFor(row.listing.id),
      reviewStats(row.listing.sellerId),
    );
  }

  function imageCount(listingId: string): number {
    const row = client.db
      .select({ total: sql<number>`count(*)` })
      .from(listingImages)
      .where(eq(listingImages.listingId, listingId))
      .get() as { total: number };
    return row.total;
  }

  function requireOwnedListing(
    ownerId: string,
    listingId: string,
  ): { listing: ListingRow; count: number } {
    const listing = client.db.select().from(listings).where(eq(listings.id, listingId)).get();
    if (listing === undefined) {
      throw appError("NOT_FOUND");
    }
    if (listing.sellerId !== ownerId) {
      throw appError("FORBIDDEN");
    }
    return { listing, count: imageCount(listing.id) };
  }

  function requireListing(listingId: string): ListingRow {
    const listing = client.db.select().from(listings).where(eq(listings.id, listingId)).get();
    if (listing === undefined) {
      throw appError("NOT_FOUND");
    }
    return listing;
  }

  function requireAdminActor(adminId: string): void {
    const admin = client.db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, adminId))
      .get();
    if (admin === undefined || admin.role !== "ADMIN") {
      throw appError("FORBIDDEN");
    }
  }

  function hasOrder(listingId: string): boolean {
    const row = client.db
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.listingId, listingId))
      .limit(1)
      .get();
    return row !== undefined;
  }

  function pendingCancellations(listingId: string): PendingCancellation[] {
    const buyerOffers = client.db
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.listingId, listingId),
          eq(offers.kind, "BUYER_OFFER"),
          eq(offers.status, "PENDING"),
        ),
      )
      .all();
    const counters = client.db
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.listingId, listingId),
          eq(offers.kind, "SELLER_COUNTER"),
          eq(offers.status, "PENDING"),
        ),
      )
      .all();

    const cancellations: PendingCancellation[] = buyerOffers.map((offer) => ({
      offerId: offer.id,
      buyerId: offer.buyerId,
      amountAm: offer.amountAm,
      holdAm: offer.amountAm + offer.shippingAm,
    }));

    for (const counter of counters) {
      // The offers CHECK guarantees a counter has a parent, and the foreign key
      // guarantees the parent row exists.
      const parent = client.db
        .select({ amountAm: offers.amountAm, shippingAm: offers.shippingAm })
        .from(offers)
        .where(eq(offers.id, counter.parentOfferId as string))
        .get() as { amountAm: number; shippingAm: number };
      cancellations.push({
        offerId: counter.id,
        buyerId: counter.buyerId,
        amountAm: parent.amountAm,
        holdAm: parent.amountAm + parent.shippingAm,
      });
    }

    return cancellations;
  }

  function applyCancellations(
    cancellations: PendingCancellation[],
    listingTitle: string,
    now: number,
    actorId: string,
  ): void {
    const credit = feeCreditAm("OFFER_CANCELLED_BY_REMOVAL");
    for (const cancellation of cancellations) {
      client.db
        .update(offers)
        .set({ status: "CANCELLED", respondedAt: now, updatedAt: now })
        .where(eq(offers.id, cancellation.offerId))
        .run();
      ledger.post({
        type: "OFFER_HOLD_RELEASE",
        referenceType: "OFFER",
        referenceId: cancellation.offerId,
        description: "Libération de la retenue d'offre",
        createdBy: actorId,
        lines: [
          { account: userAmAvailable(cancellation.buyerId), amount: cancellation.holdAm },
          { account: userAmHeld(cancellation.buyerId), amount: -cancellation.holdAm },
        ],
      });
      ledger.post({
        type: "FEE_CREDIT",
        referenceType: "OFFER",
        referenceId: cancellation.offerId,
        description: "Crédit de frais d'offre annulée",
        createdBy: actorId,
        lines: [
          { account: PLATFORM_AM_REVENUE, amount: -credit },
          { account: userAmAvailable(cancellation.buyerId), amount: credit },
        ],
      });
      notify(client.db, crypto, {
        userId: cancellation.buyerId,
        link: `/offres/${cancellation.offerId}`,
        now,
        content: offerRejectedNotification(listingTitle, cancellation.amountAm),
      });
    }
  }

  /**
   * Callers have just written the listing on the same connection, so the joined
   * detail must exist. A missing row would mean a corrupted database.
   */
  function detailOrThrow(listingId: string): ListingDetail {
    return loadDetail(listingId) as ListingDetail;
  }

  return {
    create(sellerId, input) {
      const category = client.db
        .select()
        .from(categories)
        .where(eq(categories.id, input.categoryId))
        .get();
      if (category === undefined) {
        throw appError("VALIDATION_ERROR");
      }

      validateListingDraft({
        title: input.title,
        description: input.description,
        categoryId: input.categoryId,
        condition: input.condition,
        city: input.city,
        askAm: input.askAm,
        minOfferAm: input.minOfferAm,
        shippingAm: input.shippingAm,
        priceDropEnabled: input.priceDropEnabled,
        durationDays: input.durationDays,
        imageCount: input.images.length,
      });

      const saved = input.images.map(validateImage);
      const now = clock.now();
      const listingId = crypto.randomUuid();
      const storedImages = saved.map((image, index) => {
        const filePath = `${LISTING_MEDIA_PREFIX}${crypto.randomUuid()}.${image.extension}`;
        return {
          id: crypto.randomUuid(),
          path: filePath,
          mime: image.mimeType,
          sizeBytes: image.bytes.length,
          sortOrder: index,
          bytes: image.bytes,
        };
      });

      try {
        for (const image of storedImages) {
          files.save(image.path, image.bytes);
        }

        const result = withTransaction(client, (db) => {
          const categoryRow = db
            .select({ id: categories.id })
            .from(categories)
            .where(eq(categories.id, input.categoryId))
            .get();
          if (categoryRow === undefined) {
            throw appError("VALIDATION_ERROR");
          }

          const inserted = db
            .insert(listings)
            .values({
              id: listingId,
              sellerId,
              categoryId: input.categoryId,
              title: input.title.trim(),
              description: input.description.trim(),
              condition: input.condition,
              city: input.city,
              askAm: input.askAm,
              minOfferAm: input.minOfferAm,
              shippingAm: input.shippingAm,
              initialAskAm: input.askAm,
              offerCount: 0,
              priceDropEnabled: input.priceDropEnabled ? 1 : 0,
              status: "ACTIVE",
              expiresAt: listingExpiresAt(now, input.durationDays as ListingDuration),
              createdAt: now,
              updatedAt: now,
            })
            .returning()
            .get();
          if (inserted === undefined) {
            throw appError("INTERNAL_ERROR");
          }

          db.insert(listingImages)
            .values(
              storedImages.map((image) => ({
                id: image.id,
                listingId,
                path: image.path,
                mime: image.mime,
                sizeBytes: image.sizeBytes,
                sortOrder: image.sortOrder,
              })),
            )
            .run();

          const transactionId = ledger.post({
            type: "LISTING_FEE",
            referenceType: "LISTING",
            referenceId: listingId,
            description: "Frais de publication",
            createdBy: sellerId,
            lines: [
              { account: userAmAvailable(sellerId), amount: -FEE_AM.listing },
              { account: PLATFORM_AM_REVENUE, amount: FEE_AM.listing },
            ],
          });

          notify(db, crypto, {
            userId: sellerId,
            link: `/annonces/${listingId}`,
            now,
            content: listingPublishedNotification(inserted.title),
          });

          return { transactionId, listing: inserted };
        });

        return {
          listing: detailOrThrow(result.listing.id),
          fee_am: FEE_AM.listing,
          transaction_id: result.transactionId,
        };
      } catch (error) {
        for (const image of storedImages) {
          files.remove(image.path);
        }
        if (error instanceof InsufficientFundsError) {
          throw appError("INSUFFICIENT_FUNDS");
        }
        throw error;
      }
    },

    update(ownerId, listingId, input) {
      const { listing, count } = requireOwnedListing(ownerId, listingId);
      if (!canEdit(listing.status as ListingStatus)) {
        throw appError("CONFLICT");
      }

      const next = {
        title: (input.title ?? listing.title).trim(),
        description: (input.description ?? listing.description).trim(),
        categoryId: input.categoryId ?? listing.categoryId,
        condition: input.condition ?? listing.condition,
        city: input.city ?? listing.city,
        askAm: input.askAm ?? listing.askAm,
        minOfferAm: input.minOfferAm ?? listing.minOfferAm,
        shippingAm: input.shippingAm ?? listing.shippingAm,
        priceDropEnabled: input.priceDropEnabled ?? listing.priceDropEnabled === 1,
        imageCount: count,
      };

      const category = client.db
        .select({ id: categories.id })
        .from(categories)
        .where(eq(categories.id, next.categoryId))
        .get();
      if (category === undefined) {
        throw appError("VALIDATION_ERROR");
      }

      validateListingEdit(next);

      const askChanged = next.askAm !== listing.askAm;
      const material =
        askChanged ||
        next.minOfferAm !== listing.minOfferAm ||
        next.shippingAm !== listing.shippingAm ||
        next.categoryId !== listing.categoryId ||
        next.condition !== listing.condition ||
        next.priceDropEnabled !== (listing.priceDropEnabled === 1);

      const now = clock.now();
      let transactionId: string | null = null;

      translateInsufficientFunds(() => {
        withTransaction(client, () => {
          client.db
            .update(listings)
            .set({
              title: next.title,
              description: next.description,
              categoryId: next.categoryId,
              condition: next.condition,
              city: next.city,
              askAm: next.askAm,
              minOfferAm: next.minOfferAm,
              shippingAm: next.shippingAm,
              priceDropEnabled: next.priceDropEnabled ? 1 : 0,
              ...(askChanged ? { initialAskAm: next.askAm } : {}),
              updatedAt: now,
            })
            .where(eq(listings.id, listing.id))
            .run();

          if (material) {
            transactionId = ledger.post({
              type: "EDIT_FEE",
              referenceType: "LISTING",
              referenceId: listing.id,
              description: "Frais de modification d'annonce",
              createdBy: ownerId,
              lines: [
                { account: userAmAvailable(ownerId), amount: -FEE_AM.materialEdit },
                { account: PLATFORM_AM_REVENUE, amount: FEE_AM.materialEdit },
              ],
            });
          }
        });
      });

      return {
        listing: detailOrThrow(listing.id),
        fee_am: material ? FEE_AM.materialEdit : 0,
        transaction_id: transactionId,
      };
    },

    applyPaidOffer(listingId) {
      const listing = requireListing(listingId);
      if (listing.status !== "ACTIVE") {
        throw appError("CONFLICT");
      }

      const result = applyPaidOfferPriceDrop({
        askAm: listing.askAm,
        minOfferAm: listing.minOfferAm,
        initialAskAm: listing.initialAskAm,
        priceDropEnabled: listing.priceDropEnabled === 1,
        offerCount: listing.offerCount,
      });

      client.db
        .update(listings)
        .set({
          askAm: result.askAm,
          offerCount: result.offerCount,
          updatedAt: clock.now(),
        })
        .where(eq(listings.id, listing.id))
        .run();

      return { ask_am: result.askAm, offer_count: result.offerCount };
    },

    pause(ownerId, listingId) {
      const { listing } = requireOwnedListing(ownerId, listingId);
      if (!canPause(listing.status as ListingStatus)) {
        throw appError("CONFLICT");
      }
      const now = clock.now();
      withTransaction(client, (db) => {
        db.update(listings)
          .set({ status: "PAUSED", updatedAt: now })
          .where(eq(listings.id, listing.id))
          .run();
        notify(db, crypto, {
          userId: listing.sellerId,
          link: "/vendre/annonces",
          now,
          content: listingPausedNotification(listing.title),
        });
      });
      return detailOrThrow(listing.id);
    },

    resume(ownerId, listingId) {
      const { listing } = requireOwnedListing(ownerId, listingId);
      if (!canResume(listing.status as ListingStatus, listing.expiresAt, clock.now())) {
        throw appError("CONFLICT");
      }
      const now = clock.now();
      withTransaction(client, (db) => {
        db.update(listings)
          .set({ status: "ACTIVE", updatedAt: now })
          .where(eq(listings.id, listing.id))
          .run();
        notify(db, crypto, {
          userId: listing.sellerId,
          link: `/annonces/${listing.id}`,
          now,
          content: listingResumedNotification(listing.title),
        });
      });
      return detailOrThrow(listing.id);
    },

    getRemovalQuote(ownerId, listingId) {
      const listing = requireListing(listingId);
      if (listing.sellerId !== ownerId) {
        throw appError("FORBIDDEN");
      }
      if (!canSellerRemove(listing.status as ListingStatus, hasOrder(listing.id))) {
        throw appError("CONFLICT");
      }

      const cancellations = pendingCancellations(listing.id);
      return {
        fee_am: removalFeeAm(cancellations.length > 0),
        cancelled_offer_count: cancellations.length,
      };
    },

    remove(ownerId, listingId) {
      const listing = requireListing(listingId);
      if (listing.sellerId !== ownerId) {
        throw appError("FORBIDDEN");
      }
      if (!canSellerRemove(listing.status as ListingStatus, hasOrder(listing.id))) {
        throw appError("CONFLICT");
      }

      const cancellations = pendingCancellations(listing.id);
      const fee = removalFeeAm(cancellations.length > 0);
      const now = clock.now();

      const transactionId = translateInsufficientFunds(() =>
        withTransaction(client, () => {
          const id = ledger.post({
            type: "REMOVAL_FEE",
            referenceType: "LISTING",
            referenceId: listing.id,
            description: "Frais de retrait d'annonce",
            createdBy: ownerId,
            lines: [
              { account: userAmAvailable(ownerId), amount: -fee },
              { account: PLATFORM_AM_REVENUE, amount: fee },
            ],
          });
          applyCancellations(cancellations, listing.title, now, ownerId);
          client.db
            .update(listings)
            .set({
              status: "REMOVED",
              removedAt: now,
              removalReason: null,
              updatedAt: now,
            })
            .where(eq(listings.id, listing.id))
            .run();
          notify(client.db, crypto, {
            userId: listing.sellerId,
            link: "/vendre/annonces",
            now,
            content: listingRemovedNotification(listing.title),
          });
          return id;
        }),
      );

      return {
        fee_am: fee,
        cancelled_offer_count: cancellations.length,
        transaction_id: transactionId,
      };
    },

    adminRemove(adminId, listingId, reason) {
      requireAdminActor(adminId);
      const listing = requireListing(listingId);
      if (!canAdminRemove(listing.status as ListingStatus, hasOrder(listing.id))) {
        throw appError("CONFLICT");
      }

      const cancellations = pendingCancellations(listing.id);
      const now = clock.now();

      withTransaction(client, () => {
        applyCancellations(cancellations, listing.title, now, adminId);
        client.db
          .update(listings)
          .set({
            status: "REMOVED",
            removedAt: now,
            removalReason: reason,
            updatedAt: now,
          })
          .where(eq(listings.id, listing.id))
          .run();
        client.db
          .insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: adminId,
            action: "LISTING_ADMIN_REMOVE",
            entityType: "LISTING",
            entityId: listing.id,
            metadataJson: JSON.stringify({ reason }),
            createdAt: now,
          })
          .run();
        notify(client.db, crypto, {
          userId: listing.sellerId,
          link: "/vendre/annonces",
          now,
          content: listingRemovedNotification(listing.title),
        });
      });

      return {
        listing: detailOrThrow(listing.id),
        cancelled_offer_count: cancellations.length,
      };
    },

    search(query) {
      const conditions = [eq(listings.status, "ACTIVE")];
      const q = query.q?.trim();
      if (q !== undefined && q !== "") {
        const pattern = `%${escapeLike(q)}%`;
        conditions.push(
          sql`(${listings.title} LIKE ${pattern} ESCAPE '\\' OR ${listings.description} LIKE ${pattern} ESCAPE '\\')`,
        );
      }
      if (query.category !== undefined) {
        conditions.push(eq(categories.slug, query.category));
      }
      if (query.condition !== undefined) {
        conditions.push(eq(listings.condition, query.condition));
      }
      if (query.city !== undefined) {
        conditions.push(eq(listings.city, query.city));
      }
      if (query.min !== undefined) {
        conditions.push(gte(listings.askAm, query.min));
      }
      if (query.max !== undefined) {
        conditions.push(lte(listings.askAm, query.max));
      }
      const where = and(...conditions);
      const { sort, page, limit } = query;

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(listings)
        .innerJoin(categories, eq(categories.id, listings.categoryId))
        .where(where)
        .get() as { total: number };

      const orderBy =
        sort === "price_asc"
          ? [asc(listings.askAm), asc(listings.id)]
          : sort === "price_desc"
            ? [desc(listings.askAm), asc(listings.id)]
            : [desc(listings.createdAt), asc(listings.id)];

      const rows = client.db
        .select({ listing: listings, category: categories, seller: users })
        .from(listings)
        .innerJoin(categories, eq(categories.id, listings.categoryId))
        .innerJoin(users, eq(users.id, listings.sellerId))
        .where(where)
        .orderBy(...orderBy)
        .limit(limit)
        .offset((page - 1) * limit)
        .all();

      const statsBySeller = new Map<string, SellerReviewStats>();
      const data = rows.map((row) => {
        let stats = statsBySeller.get(row.listing.sellerId);
        if (stats === undefined) {
          stats = reviewStats(row.listing.sellerId);
          statsBySeller.set(row.listing.sellerId, stats);
        }
        return toSummary(row.listing, row.category, row.seller, imagesFor(row.listing.id));
      });

      return { data, page, limit, total: totalRow.total };
    },

    listForAdmin(adminId, query) {
      requireAdminActor(adminId);

      const where = query.status === undefined ? undefined : eq(listings.status, query.status);

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(listings)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select({ listing: listings, category: categories, seller: users })
        .from(listings)
        .innerJoin(categories, eq(categories.id, listings.categoryId))
        .innerJoin(users, eq(users.id, listings.sellerId))
        .where(where)
        .orderBy(desc(listings.createdAt), asc(listings.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map((row) =>
          toSummary(row.listing, row.category, row.seller, imagesFor(row.listing.id)),
        ),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    getPublic(id) {
      const detail = loadDetail(id);
      if (detail === undefined || detail.status === "REMOVED") {
        throw appError("NOT_FOUND");
      }
      return detail;
    },

    getSellerProfile(sellerId, page, limit) {
      const seller = client.db.select().from(users).where(eq(users.id, sellerId)).get();
      if (seller === undefined) {
        throw appError("NOT_FOUND");
      }

      const activeRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(listings)
        .where(and(eq(listings.sellerId, sellerId), eq(listings.status, "ACTIVE")))
        .get() as { total: number };
      const soldRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(listings)
        .where(and(eq(listings.sellerId, sellerId), eq(listings.status, "SOLD")))
        .get() as { total: number };
      const stats = reviewStats(sellerId);

      const rows = client.db
        .select({ listing: listings, category: categories, seller: users })
        .from(listings)
        .innerJoin(categories, eq(categories.id, listings.categoryId))
        .innerJoin(users, eq(users.id, listings.sellerId))
        .where(and(eq(listings.sellerId, sellerId), eq(listings.status, "ACTIVE")))
        .orderBy(desc(listings.createdAt), asc(listings.id))
        .limit(limit)
        .offset((page - 1) * limit)
        .all();

      return {
        data: {
          id: seller.id,
          name: seller.name,
          member_since: seller.createdAt,
          rating: stats.rating,
          review_count: stats.review_count,
          active_listing_count: activeRow.total,
          sold_count: soldRow.total,
        },
        listings: rows.map((row) =>
          toSummary(row.listing, row.category, row.seller, imagesFor(row.listing.id)),
        ),
        page,
        limit,
        total: activeRow.total,
      };
    },

    listForSeller(sellerId) {
      const rows = client.db
        .select({ listing: listings, category: categories, seller: users })
        .from(listings)
        .innerJoin(categories, eq(categories.id, listings.categoryId))
        .innerJoin(users, eq(users.id, listings.sellerId))
        .where(eq(listings.sellerId, sellerId))
        .orderBy(desc(listings.createdAt), asc(listings.id))
        .all();

      const statsBySeller = new Map<string, SellerReviewStats>();
      return rows.map((row) => {
        let stats = statsBySeller.get(row.listing.sellerId);
        if (stats === undefined) {
          stats = reviewStats(row.listing.sellerId);
          statsBySeller.set(row.listing.sellerId, stats);
        }
        return toDetail(row.listing, row.category, row.seller, imagesFor(row.listing.id), stats);
      });
    },

    addImage(ownerId, listingId, image) {
      const { listing, count } = requireOwnedListing(ownerId, listingId);
      if (listing.status !== "ACTIVE" && listing.status !== "PAUSED") {
        throw appError("CONFLICT");
      }
      const saved = validateImage(image);
      if (count >= LISTING_IMAGE_MAX) {
        throw appError("CONFLICT");
      }

      const id = crypto.randomUuid();
      const filePath = `${LISTING_MEDIA_PREFIX}${crypto.randomUuid()}.${saved.extension}`;

      try {
        files.save(filePath, saved.bytes);
        const inserted = withTransaction(client, (db) => {
          const row = db
            .insert(listingImages)
            .values({
              id,
              listingId,
              path: filePath,
              mime: saved.mimeType,
              sizeBytes: saved.bytes.length,
              sortOrder: count,
            })
            .returning()
            .get();
          if (row === undefined) {
            throw appError("INTERNAL_ERROR");
          }
          return row;
        });
        return toImage(inserted);
      } catch (error) {
        files.remove(filePath);
        throw error;
      }
    },

    removeImage(ownerId, listingId, imageId) {
      const { listing, count } = requireOwnedListing(ownerId, listingId);
      const image = client.db
        .select()
        .from(listingImages)
        .where(and(eq(listingImages.id, imageId), eq(listingImages.listingId, listing.id)))
        .get();
      if (image === undefined) {
        throw appError("NOT_FOUND");
      }
      if (count <= 1) {
        throw appError("CONFLICT");
      }

      withTransaction(client, (db) => {
        db.delete(listingImages).where(eq(listingImages.id, image.id)).run();
      });
      files.remove(image.path);
    },

    getPublicImage(fileName) {
      if (!LISTING_FILE_PATTERN.test(fileName)) {
        throw appError("NOT_FOUND");
      }
      const row = client.db
        .select()
        .from(listingImages)
        .where(eq(listingImages.path, `${LISTING_MEDIA_PREFIX}${fileName}`))
        .get();
      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      try {
        return { data: files.read(row.path), mimeType: row.mime };
      } catch {
        throw appError("NOT_FOUND");
      }
    },
  };
}
