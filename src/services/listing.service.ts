import path from "node:path";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, withTransaction } from "../db/client.js";
import { categories, listingImages, listings, reviews, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { FEE_AM } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import {
  LISTING_IMAGE_MAX,
  type ListingDuration,
  listingExpiresAt,
  validateListingDraft,
} from "../domain/listing.js";
import { MINOR_PER_AM } from "../domain/money.js";
import type { Clock } from "../lib/clock.js";
import { type Crypto, createCrypto } from "../lib/crypto.js";
import { createFiles, type Files } from "../lib/files.js";
import { createLedgerService, InsufficientFundsError } from "./ledger.service.js";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const LISTING_MEDIA_PREFIX = "listings/";
const LISTING_FILE_PATTERN = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;
const DEFAULT_SEARCH_SORT: ListingSort = "newest";
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;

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

export type ListingSearchQuery = {
  q?: string;
  category?: string;
  condition?: string;
  city?: string;
  min?: number;
  max?: number;
  sort?: ListingSort;
  page?: number;
  limit?: number;
};

export type ListingPublicImage = {
  data: Uint8Array;
  mimeType: string;
};

export type ListingService = {
  create(sellerId: string, input: ListingCreateInput): ListingCreateResult;
  search(query: ListingSearchQuery): ListingListPage;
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
  if (data.length < signature.length) {
    return false;
  }
  return signature.every((byte, index) => data[index] === byte);
}

function matchesAt(data: Uint8Array, offset: number, signature: readonly number[]): boolean {
  if (data.length < offset + signature.length) {
    return false;
  }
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
    const row = client.db
      .select({
        count: sql<number>`count(*)`,
        average: sql<number | null>`avg(${reviews.rating})`,
      })
      .from(reviews)
      .where(eq(reviews.sellerId, sellerId))
      .get();
    if (row === undefined) {
      return { rating: null, review_count: 0 };
    }
    return {
      rating: row.average === null ? null : row.average,
      review_count: row.count,
    };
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

          return { transactionId, listing: inserted };
        });

        const detail = loadDetail(result.listing.id);
        if (detail === undefined) {
          throw appError("INTERNAL_ERROR");
        }
        return {
          listing: detail,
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
      const sort = query.sort ?? DEFAULT_SEARCH_SORT;
      const page = query.page ?? DEFAULT_PAGE;
      const limit = query.limit ?? DEFAULT_LIMIT;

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
