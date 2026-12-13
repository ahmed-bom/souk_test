import type { Context, Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import type { ListingStatus } from "../../domain/listing.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import {
  createListingService,
  type ListingImageInput,
  type ListingSearchQuery,
  type ListingSort,
} from "../../services/listing.service.js";
import { currentUser, requireAdmin, requireAuth, requireKyc } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import {
  AdminListingRemoveSchema,
  AdminListingsQuerySchema,
  decodeInput,
  ListingCreateFormSchema,
  ListingSearchQuerySchema,
  ListingUpdateSchema,
  SellerProfileQuerySchema,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type ListingRouteDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  rateLimiter: RateLimiter;
};

type FormValue = string | File | (string | File)[];

type MultipartBody = Record<string, FormValue>;

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const DEFAULT_SORT: ListingSort = "newest";

async function parseMultipart(c: Context): Promise<MultipartBody> {
  try {
    return (await c.req.parseBody({ all: true })) as MultipartBody;
  } catch {
    throw appError("MALFORMED_REQUEST");
  }
}

function singleValue(body: MultipartBody, key: string): unknown {
  const value = body[key];
  return Array.isArray(value) ? value[0] : value;
}

function fileInput(value: unknown): File {
  if (!(value instanceof File)) {
    throw appError("VALIDATION_ERROR");
  }
  return value;
}

function imageFiles(value: FormValue | undefined): File[] {
  if (value === undefined) {
    return [];
  }
  const values = Array.isArray(value) ? value : [value];
  if (values.some((entry) => !(entry instanceof File))) {
    throw appError("VALIDATION_ERROR");
  }
  return values as File[];
}

async function imageInput(file: File): Promise<ListingImageInput> {
  const data = new Uint8Array(await file.arrayBuffer());
  return { data, filename: file.name, mimeType: file.type };
}

export function registerListingRoutes(app: Hono, deps: ListingRouteDeps): void {
  const { config, client, clock, crypto, rateLimiter } = deps;
  const listings = createListingService({ client, clock, config, crypto });
  const uploadLimit = rateLimitMiddleware({ action: "UPLOAD", limiter: rateLimiter, config });
  const idempotency = (endpoint: string) => idempotencyMiddleware({ client, clock, endpoint });

  app.get("/api/v1/listings", (c) => {
    const query = decodeInput(ListingSearchQuerySchema, c.req.query());
    const search: ListingSearchQuery = {
      sort: query.sort ?? DEFAULT_SORT,
      page: query.page ?? DEFAULT_PAGE,
      limit: query.limit ?? DEFAULT_LIMIT,
    };
    if (query.q !== undefined) {
      search.q = query.q;
    }
    if (query.category !== undefined) {
      search.category = query.category;
    }
    if (query.condition !== undefined) {
      search.condition = query.condition;
    }
    if (query.city !== undefined) {
      search.city = query.city;
    }
    if (query.min !== undefined) {
      search.min = query.min;
    }
    if (query.max !== undefined) {
      search.max = query.max;
    }
    return c.json(listings.search(search));
  });

  app.get("/api/v1/listings/:id", (c) => c.json({ data: listings.getPublic(c.req.param("id")) }));

  app.get("/api/v1/sellers/:id", (c) => {
    const query = decodeInput(SellerProfileQuerySchema, c.req.query());
    return c.json(
      listings.getSellerProfile(
        c.req.param("id"),
        query.page ?? DEFAULT_PAGE,
        query.limit ?? DEFAULT_LIMIT,
      ),
    );
  });

  app.post(
    "/api/v1/listings",
    requireAuth(),
    requireKyc(),
    uploadLimit,
    idempotency("listings.create"),
    async (c) => {
      const user = currentUser(c);
      const body = await parseMultipart(c);
      const form = decodeInput(ListingCreateFormSchema, {
        title: singleValue(body, "title"),
        description: singleValue(body, "description"),
        category_id: singleValue(body, "category_id"),
        condition: singleValue(body, "condition"),
        city: singleValue(body, "city"),
        ask_am: singleValue(body, "ask_am"),
        min_offer_am: singleValue(body, "min_offer_am"),
        shipping_am: singleValue(body, "shipping_am"),
        price_drop_enabled: singleValue(body, "price_drop_enabled"),
        duration_days: singleValue(body, "duration_days"),
      });
      const files = imageFiles(body.images);
      const images = await Promise.all(files.map(imageInput));

      const result = listings.create(user.id, {
        title: form.title,
        description: form.description,
        categoryId: form.category_id,
        condition: form.condition,
        city: form.city,
        askAm: form.ask_am,
        minOfferAm: form.min_offer_am,
        shippingAm: form.shipping_am,
        priceDropEnabled: form.price_drop_enabled === "true",
        durationDays: form.duration_days,
        images,
      });
      return c.json({ data: result }, 201);
    },
  );

  app.patch(
    "/api/v1/listings/:id",
    requireAuth(),
    requireKyc(),
    idempotency("listings.update"),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(ListingUpdateSchema, await readJsonBody(c));
      const result = listings.update(user.id, c.req.param("id"), {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.city === undefined ? {} : { city: input.city }),
        ...(input.ask_am === undefined ? {} : { askAm: input.ask_am }),
        ...(input.min_offer_am === undefined ? {} : { minOfferAm: input.min_offer_am }),
        ...(input.shipping_am === undefined ? {} : { shippingAm: input.shipping_am }),
        ...(input.category_id === undefined ? {} : { categoryId: input.category_id }),
        ...(input.condition === undefined ? {} : { condition: input.condition }),
        ...(input.price_drop_enabled === undefined
          ? {}
          : { priceDropEnabled: input.price_drop_enabled }),
      });
      return c.json({ data: result });
    },
  );

  app.post(
    "/api/v1/listings/:id/pause",
    requireAuth(),
    requireKyc(),
    idempotency("listings.pause"),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { listing: listings.pause(user.id, c.req.param("id")) } });
    },
  );

  app.post(
    "/api/v1/listings/:id/resume",
    requireAuth(),
    requireKyc(),
    idempotency("listings.resume"),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: { listing: listings.resume(user.id, c.req.param("id")) } });
    },
  );

  app.delete(
    "/api/v1/listings/:id",
    requireAuth(),
    requireKyc(),
    idempotency("listings.remove"),
    (c) => {
      const user = currentUser(c);
      return c.json({ data: listings.remove(user.id, c.req.param("id")) });
    },
  );

  app.get("/api/v1/admin/listings", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(AdminListingsQuerySchema, c.req.query());
    return c.json(
      listings.listForAdmin(user.id, {
        page: query.page ?? DEFAULT_PAGE,
        limit: query.limit ?? DEFAULT_LIMIT,
        ...(query.status === undefined
          ? {}
          : { status: query.status.toUpperCase() as ListingStatus }),
      }),
    );
  });

  const readOnly = (): never => {
    throw appError("NOT_FOUND");
  };

  app.all("/api/v1/admin/listings", requireAuth(), requireAdmin(), readOnly);

  app.post(
    "/api/v1/admin/listings/:id/remove",
    requireAuth(),
    requireAdmin(),
    idempotency("listings.admin_remove"),
    async (c) => {
      const user = currentUser(c);
      const input = decodeInput(AdminListingRemoveSchema, await readJsonBody(c));
      return c.json({
        data: listings.adminRemove(user.id, c.req.param("id"), input.reason),
      });
    },
  );

  app.post("/api/v1/listings/:id/images", requireAuth(), requireKyc(), uploadLimit, async (c) => {
    const user = currentUser(c);
    const body = await parseMultipart(c);
    const file = fileInput(singleValue(body, "image"));
    const input = await imageInput(file);
    return c.json({ data: listings.addImage(user.id, c.req.param("id"), input) }, 201);
  });

  app.delete("/api/v1/listings/:id/images/:imageId", requireAuth(), requireKyc(), (c) => {
    const user = currentUser(c);
    listings.removeImage(user.id, c.req.param("id"), c.req.param("imageId"));
    return c.body(null, 204);
  });

  app.get("/media/listings/:file", (c) => {
    const image = listings.getPublicImage(c.req.param("file"));
    const bytes = new Uint8Array(image.data.byteLength);
    bytes.set(image.data);
    return c.body(bytes, 200, {
      "Content-Type": image.mimeType,
      "Cache-Control": "public, max-age=31536000, immutable",
    });
  });
}
