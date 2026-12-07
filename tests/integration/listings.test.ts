import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ledgerTransactions, listingImages, listings, reviews } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createOffer,
  createOrder,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  ledgerTransactionType,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M4-03 listing create and read contract (manager-defined, PLAN.md §5.2, §8.1, §8.3,
// §9, §10.6; docs/API.md §1, §6, §14):
// - POST /api/v1/listings is KYC-only multipart with CSRF and an Idempotency-Key
//   (header or form field). It charges exactly 2 AM to PLATFORM_AM_REVENUE as
//   LISTING_FEE, publishes an ACTIVE listing with the clock-derived expiry, and
//   returns { listing, fee_am: 200, transaction_id }.
// - Insufficient funds (less than 200 minor) -> 409 INSUFFICIENT_FUNDS with no listing
//   row, no image rows, and no files left behind.
// - Invalid fields, unknown category, and invalid images -> 422 VALIDATION_ERROR with
//   zero side effects. Duplicate key + identical multipart payload replays the stored 201;
//   duplicate key + different payload -> 409 IDEMPOTENCY_CONFLICT.
// - GET /api/v1/listings is anonymous with search, filters, sort, and pagination; only
//   ACTIVE listings are public and summaries never include descriptions or full images.
// - GET /api/v1/listings/:id is anonymous for ACTIVE, PAUSED, SOLD, and EXPIRED and
//   never exposes offer amounts, buyers, addresses, documents, or emails.
// - GET /api/v1/sellers/:id is anonymous with only public profile data and paginated
//   ACTIVE listings.
// - createListingService(...).listForSeller returns every status, newest first, and
//   never another seller's rows.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// sessions, and the injected clock. No domain, service, or database mock.

const DAY_MS = 86_400_000;
const FEE_AM = 200;

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const FAKE_BYTES = new TextEncoder().encode("plain text pretending to be a listing image");

const DETAIL_KEYS = [
  "ask_am",
  "category",
  "city",
  "condition",
  "created_at",
  "description",
  "expires_at",
  "id",
  "images",
  "initial_ask_am",
  "min_offer_am",
  "offer_count",
  "price_drop_count",
  "price_drop_enabled",
  "seller",
  "seller_id",
  "shipping_am",
  "status",
  "title",
];

const SUMMARY_KEYS = [
  "ask_am",
  "category",
  "city",
  "condition",
  "created_at",
  "expires_at",
  "id",
  "image",
  "initial_ask_am",
  "min_offer_am",
  "offer_count",
  "price_drop_count",
  "price_drop_enabled",
  "seller",
  "seller_id",
  "shipping_am",
  "status",
  "title",
];

const IMAGE_KEYS = ["id", "mime", "size_bytes", "sort_order", "url"];
const CATEGORY_KEYS = ["id", "name_fr", "slug"];
const DETAIL_SELLER_KEYS = ["id", "member_since", "name", "rating", "review_count"];
const SUMMARY_SELLER_KEYS = ["id", "name"];
const PROFILE_KEYS = [
  "active_listing_count",
  "id",
  "member_since",
  "name",
  "rating",
  "review_count",
  "sold_count",
];

type ListingImageDto = {
  id: string;
  url: string;
  mime: string;
  size_bytes: number;
  sort_order: number;
};

type ListingCategoryDto = {
  id: string;
  slug: string;
  name_fr: string;
};

type ListingSellerDto = {
  id: string;
  name: string;
  rating: number | null;
  review_count: number;
  member_since: number;
};

type ListingDetail = {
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

type ListingSummary = Omit<ListingDetail, "description" | "images" | "seller"> & {
  image: ListingImageDto | null;
  seller: { id: string; name: string };
};

type ListingListBody = {
  data: ListingSummary[];
  page: number;
  limit: number;
  total: number;
};

type ListingDetailBody = { data: ListingDetail };

type SellerProfileBody = {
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

type CreateListingBody = {
  data: { listing: ListingDetail; fee_am: number; transaction_id: string };
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type ListingService = {
  listForSeller(sellerId: string): ListingDetail[];
};

type ListingServiceFactory = (deps: {
  client: TestHttpApp["client"];
  clock: TestHttpApp["clock"];
  config: TestHttpApp["config"];
}) => ListingService;

let harness: TestHttpApp;
let categoryId: string;
let seller: UserRow;
let sellerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  categoryId = "cat_electronique";
  seller = createKycUser(harness.client, { email: "listing-seller@example.com" });
  sellerSession = createAuthSession(harness, seller);
  postWelcomeBonus(harness.client, seller.id, 100_000);
  postBuyAmSetup(harness.client, seller.id, 50_000);
});

afterEach(() => {
  harness.cleanup();
});

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

function filesUnderUploads(): string[] {
  if (!existsSync(harness.uploadDir)) {
    return [];
  }
  return (readdirSync(harness.uploadDir, { recursive: true, encoding: "utf8" }) as string[])
    .filter((entry) => statSync(path.join(harness.uploadDir, entry)).isFile())
    .sort();
}

function imageFile(bytes: Uint8Array<ArrayBuffer>, name: string, type: string): File {
  return new File([bytes], name, { type });
}

type ListingFormOverrides = {
  title?: string | null;
  description?: string | null;
  category_id?: string | null;
  condition?: string | null;
  city?: string | null;
  ask_am?: string | number | null;
  min_offer_am?: string | number | null;
  shipping_am?: string | number | null;
  price_drop_enabled?: string | null;
  duration_days?: string | number | null;
  images?: readonly File[] | null;
};

function setField(form: FormData, name: string, value: string | number | null | undefined): void {
  if (value === null) {
    form.delete(name);
    return;
  }
  if (value !== undefined) {
    form.set(name, String(value));
  }
}

function listingForm(formCategoryId: string, overrides: ListingFormOverrides = {}): FormData {
  const form = new FormData();
  setField(form, "title", overrides.title === undefined ? "Vélo de ville rénové" : overrides.title);
  setField(
    form,
    "description",
    overrides.description === undefined
      ? "Vélo de ville rénové avec panier et freins neufs, prêt à rouler."
      : overrides.description,
  );
  setField(
    form,
    "category_id",
    overrides.category_id === undefined ? formCategoryId : overrides.category_id,
  );
  setField(form, "condition", overrides.condition === undefined ? "BON_ETAT" : overrides.condition);
  setField(form, "city", overrides.city === undefined ? "Casablanca" : overrides.city);
  setField(form, "ask_am", overrides.ask_am === undefined ? 50_000 : overrides.ask_am);
  setField(
    form,
    "min_offer_am",
    overrides.min_offer_am === undefined ? 25_000 : overrides.min_offer_am,
  );
  setField(
    form,
    "shipping_am",
    overrides.shipping_am === undefined ? 3_000 : overrides.shipping_am,
  );
  setField(
    form,
    "price_drop_enabled",
    overrides.price_drop_enabled === undefined ? "true" : overrides.price_drop_enabled,
  );
  setField(
    form,
    "duration_days",
    overrides.duration_days === undefined ? 14 : overrides.duration_days,
  );

  const images =
    overrides.images === undefined
      ? [imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg")]
      : overrides.images;
  if (images !== null) {
    for (const image of images) {
      form.append("images", image);
    }
  }
  return form;
}

type PostListingOptions = {
  key?: string | null;
  csrf?: string | null;
  cookies?: Record<string, string | undefined>;
};

async function postListing(
  session: AuthSessionCookies | null,
  form: FormData,
  options: PostListingOptions = {},
): Promise<Response> {
  const key = options.key === undefined ? harness.crypto.randomUuid() : options.key;
  const csrf = options.csrf === undefined ? (session?.csrfToken ?? null) : options.csrf;
  const cookies = options.cookies ?? session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, "/api/v1/listings", {
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    headers,
    form,
  });
}

async function createListingViaApi(
  form: FormData,
  session: AuthSessionCookies = sellerSession,
): Promise<CreateListingBody["data"]> {
  const response = await postListing(session, form);
  expect(response.status).toBe(201);
  const body = (await response.json()) as CreateListingBody;
  return body.data;
}

function expectListingDetailShape(detail: ListingDetail): void {
  expect(Object.keys(detail).sort()).toEqual(DETAIL_KEYS);
  expect(Object.keys(detail.category).sort()).toEqual(CATEGORY_KEYS);
  expect(Object.keys(detail.seller).sort()).toEqual(DETAIL_SELLER_KEYS);
  expect(Array.isArray(detail.images)).toBe(true);
  for (const image of detail.images) {
    expect(Object.keys(image).sort()).toEqual(IMAGE_KEYS);
    expect(image.url).toMatch(/^\/media\/listings\/[0-9a-f-]{36}\.(jpg|png|webp)$/i);
  }
}

function expectListingSummaryShape(summary: ListingSummary): void {
  expect(Object.keys(summary).sort()).toEqual(SUMMARY_KEYS);
  expect(Object.keys(summary.category).sort()).toEqual(CATEGORY_KEYS);
  expect(Object.keys(summary.seller).sort()).toEqual(SUMMARY_SELLER_KEYS);
  expect(summary).not.toHaveProperty("description");
  expect(summary).not.toHaveProperty("images");
  if (summary.image !== null) {
    expect(Object.keys(summary.image).sort()).toEqual(IMAGE_KEYS);
    expect(summary.image.url).toMatch(/^\/media\/listings\/[0-9a-f-]{36}\.(jpg|png|webp)$/i);
  }
}

function readListing(id: string): ListingRow | undefined {
  return harness.client.db.select().from(listings).where(eq(listings.id, id)).get();
}

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    category: categoryId,
    ...overrides,
  });
}

async function getListings(query = ""): Promise<ListingListBody> {
  const response = await request(harness.app, `/api/v1/listings${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as ListingListBody;
}

function loadListingService(): Promise<ListingServiceFactory> {
  const modulePath = ["..", "..", "src", "services", "listing.service.js"].join("/");
  return import(modulePath).then((module) => {
    const factory = (module as { createListingService?: ListingServiceFactory })
      .createListingService;
    if (typeof factory !== "function") {
      throw new Error("src/services/listing.service.js does not export createListingService");
    }
    return factory;
  });
}

describe("POST /api/v1/listings create", () => {
  it("publishes an ACTIVE listing, charges exactly 2 AM, and records the listing fee", async () => {
    const now = harness.clock.now();
    const before = getWalletBalances(harness.client, seller.id);
    const images = [
      imageFile(JPEG_BYTES, "avant.jpg", "image/jpeg"),
      imageFile(PNG_BYTES, "arriere.png", "image/png"),
    ];

    const created = await createListingViaApi(
      listingForm(categoryId, {
        title: "Vélo de ville rénové",
        description: "Vélo de ville rénové avec panier et freins neufs, prêt à rouler.",
        ask_am: 50_000,
        min_offer_am: 25_000,
        shipping_am: 3_000,
        price_drop_enabled: "true",
        duration_days: 14,
        images,
      }),
    );

    expect(Object.keys(created).sort()).toEqual(["fee_am", "listing", "transaction_id"]);
    expect(created.fee_am).toBe(FEE_AM);
    expect(created.transaction_id).toMatch(UUID_RE);

    const listing = created.listing;
    expectListingDetailShape(listing);
    expect(listing).toMatchObject({
      seller_id: seller.id,
      title: "Vélo de ville rénové",
      description: "Vélo de ville rénové avec panier et freins neufs, prêt à rouler.",
      condition: "BON_ETAT",
      city: "Casablanca",
      ask_am: 50_000,
      min_offer_am: 25_000,
      shipping_am: 3_000,
      initial_ask_am: 50_000,
      offer_count: 0,
      price_drop_enabled: true,
      price_drop_count: 0,
      status: "ACTIVE",
      expires_at: now + 14 * DAY_MS,
      category: {
        id: "cat_electronique",
        slug: "electronique",
        name_fr: "Électronique",
      },
      seller: {
        id: seller.id,
        name: seller.name,
        rating: null,
        review_count: 0,
        member_since: seller.createdAt,
      },
    });
    expect(listing.images).toHaveLength(2);
    expect(listing.images.map((image) => [image.mime, image.size_bytes, image.sort_order])).toEqual(
      [
        ["image/jpeg", JPEG_BYTES.length, 0],
        ["image/png", PNG_BYTES.length, 1],
      ],
    );
    expect(Number.isInteger(listing.created_at)).toBe(true);
    expect(listing.created_at).toBeGreaterThan(0);

    const row = readListing(listing.id);
    expect(row).toMatchObject({
      id: listing.id,
      sellerId: seller.id,
      categoryId: "cat_electronique",
      status: "ACTIVE",
      initialAskAm: 50_000,
      askAm: 50_000,
      minOfferAm: 25_000,
      shippingAm: 3_000,
      offerCount: 0,
      priceDropEnabled: 1,
      expiresAt: now + 14 * DAY_MS,
    });

    const imageRows = harness.client.db
      .select()
      .from(listingImages)
      .where(eq(listingImages.listingId, listing.id))
      .all()
      .sort((left, right) => left.sortOrder - right.sortOrder);
    expect(imageRows).toHaveLength(2);
    for (const imageRow of imageRows) {
      expect(existsSync(`${harness.uploadDir}/${imageRow.path}`)).toBe(true);
    }

    const after = getWalletBalances(harness.client, seller.id);
    expect(after).toEqual({
      mad: before.mad,
      amAvailable: before.amAvailable - FEE_AM,
      amHeld: before.amHeld,
    });

    const ledgerTransaction = harness.client.db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.referenceId, listing.id))
      .get();
    expect(ledgerTransaction?.id).toBe(created.transaction_id);
    expect(ledgerTransaction?.type).toBe("LISTING_FEE");
    expect(ledgerTransactionType(harness.client, created.transaction_id)).toBe("LISTING_FEE");

    const lines = ledgerLinesForTransaction(harness.client, created.transaction_id);
    expect(lines).toHaveLength(2);
    expect(lines).toContainEqual({
      id: expect.any(String),
      ownerType: "USER",
      ownerId: seller.id,
      accountKind: "USER_AM_AVAILABLE",
      currency: "AM",
      amount: -FEE_AM,
    });
    expect(lines).toContainEqual({
      id: expect.any(String),
      ownerType: "PLATFORM",
      ownerId: "PLATFORM",
      accountKind: "PLATFORM_AM_REVENUE",
      currency: "AM",
      amount: FEE_AM,
    });
    expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(0);
  });

  it("stores one to three images in upload order with detected types", async () => {
    const created = await createListingViaApi(
      listingForm(categoryId, {
        images: [
          imageFile(JPEG_BYTES, "un.jpg", "image/jpeg"),
          imageFile(PNG_BYTES, "deux.png", "image/png"),
          imageFile(WEBP_BYTES, "trois.webp", "image/webp"),
        ],
      }),
    );

    expect(created.listing.images.map((image) => [image.mime, image.sort_order])).toEqual([
      ["image/jpeg", 0],
      ["image/png", 1],
      ["image/webp", 2],
    ]);
    expect(created.listing.images.map((image) => image.url.split(".").at(-1))).toEqual([
      "jpg",
      "png",
      "webp",
    ]);
    expect(created.listing.images.map((image) => image.size_bytes)).toEqual([
      JPEG_BYTES.length,
      PNG_BYTES.length,
      WEBP_BYTES.length,
    ]);
  });

  it("maps the price-drop flag from the multipart string to a boolean", async () => {
    const created = await createListingViaApi(
      listingForm(categoryId, { price_drop_enabled: "false" }),
    );

    expect(created.listing.price_drop_enabled).toBe(false);
    expect(readListing(created.listing.id)?.priceDropEnabled).toBe(0);
  });

  it.each([7, 14, 30] as const)(
    "sets the clock-derived expiry for a %i day listing",
    async (days) => {
      const now = harness.clock.now();
      const created = await createListingViaApi(listingForm(categoryId, { duration_days: days }));

      expect(created.listing.expires_at).toBe(now + days * DAY_MS);
      expect(Number.isInteger(created.listing.created_at)).toBe(true);
      expect(created.listing.created_at).toBeGreaterThan(0);
      expect(readListing(created.listing.id)?.expiresAt).toBe(now + days * DAY_MS);
    },
  );

  const invalidCases: ReadonlyArray<readonly [string, (form: FormData) => void]> = [
    ["missing title", (form) => form.delete("title")],
    ["title shorter than 5", (form) => form.set("title", "Vélo")],
    ["title longer than 120", (form) => form.set("title", "x".repeat(121))],
    ["title that trims to nothing", (form) => form.set("title", "     ")],
    ["missing description", (form) => form.delete("description")],
    ["description shorter than 20", (form) => form.set("description", "Trop court.")],
    ["description longer than 5000", (form) => form.set("description", "x".repeat(5_001))],
    ["missing category", (form) => form.delete("category_id")],
    ["unknown category", (form) => form.set("category_id", "cat_missing")],
    ["invalid condition", (form) => form.set("condition", "NEUF_COMME")],
    ["invalid city", (form) => form.set("city", "Paris")],
    ["non-integer ask", (form) => form.set("ask_am", "15000.5")],
    ["ask below 10 AM", (form) => form.set("ask_am", "999")],
    ["ask above 500,000 AM", (form) => form.set("ask_am", "50000001")],
    ["min offer below the floor", (form) => form.set("min_offer_am", "24900")],
    ["min offer not a whole AM", (form) => form.set("min_offer_am", "25050")],
    ["min offer above ask", (form) => form.set("min_offer_am", "50100")],
    ["negative shipping", (form) => form.set("shipping_am", "-100")],
    ["shipping above 500 AM", (form) => form.set("shipping_am", "50100")],
    ["invalid price-drop flag", (form) => form.set("price_drop_enabled", "yes")],
    ["invalid duration", (form) => form.set("duration_days", "10")],
    ["no image", (form) => form.delete("images")],
    [
      "empty image file",
      (form) => form.set("images", imageFile(new Uint8Array(), "vide.jpg", "image/jpeg")),
    ],
    ["SVG image", (form) => form.set("images", imageFile(SVG_BYTES, "image.svg", "image/svg+xml"))],
    [
      "fake bytes with a JPEG name",
      (form) => form.set("images", imageFile(FAKE_BYTES, "faux.jpg", "image/jpeg")),
    ],
    [
      "more than three images",
      (form) => {
        form.append("images", imageFile(PNG_BYTES, "deux.png", "image/png"));
        form.append("images", imageFile(WEBP_BYTES, "trois.webp", "image/webp"));
        form.append("images", imageFile(JPEG_BYTES, "quatre.jpg", "image/jpeg"));
      },
    ],
  ];

  it.each(invalidCases)("rejects %s with 422 and zero side effects", async (_label, mutate) => {
    harness.rateLimiter.reset();
    const before = {
      listings: countRows(harness.client, "listings"),
      images: countRows(harness.client, "listing_images"),
      ledger: countRows(harness.client, "ledger_transactions"),
      files: filesUnderUploads(),
    };
    const form = listingForm(categoryId);
    mutate(form);

    await expectError(await postListing(sellerSession, form), 422, "VALIDATION_ERROR");

    expect(countRows(harness.client, "listings")).toBe(before.listings);
    expect(countRows(harness.client, "listing_images")).toBe(before.images);
    expect(countRows(harness.client, "ledger_transactions")).toBe(before.ledger);
    expect(filesUnderUploads()).toEqual(before.files);
  });

  it("rejects a seller with 199 minor units available with 409 INSUFFICIENT_FUNDS", async () => {
    const poor = createKycUser(harness.client, { email: "listing-poor@example.com" });
    postWelcomeBonus(harness.client, poor.id, 50_000);
    postBuyAmSetup(harness.client, poor.id, 299);
    expect(getWalletBalances(harness.client, poor.id).amAvailable).toBe(199);
    const session = createAuthSession(harness, poor);
    const before = {
      listings: countRows(harness.client, "listings"),
      images: countRows(harness.client, "listing_images"),
      ledger: countRows(harness.client, "ledger_transactions"),
      files: filesUnderUploads(),
    };

    await expectError(
      await postListing(session, listingForm(categoryId)),
      409,
      "INSUFFICIENT_FUNDS",
    );

    expect(countRows(harness.client, "listings")).toBe(before.listings);
    expect(countRows(harness.client, "listing_images")).toBe(before.images);
    expect(countRows(harness.client, "ledger_transactions")).toBe(before.ledger);
    expect(filesUnderUploads()).toEqual(before.files);
  });

  it("rejects a seller with zero available AM with 409 INSUFFICIENT_FUNDS", async () => {
    const broke = createKycUser(harness.client, { email: "listing-broke@example.com" });
    const session = createAuthSession(harness, broke);
    const before = {
      listings: countRows(harness.client, "listings"),
      files: filesUnderUploads(),
    };

    await expectError(
      await postListing(session, listingForm(categoryId)),
      409,
      "INSUFFICIENT_FUNDS",
    );

    expect(countRows(harness.client, "listings")).toBe(before.listings);
    expect(filesUnderUploads()).toEqual(before.files);
  });
});

describe("POST /api/v1/listings idempotency", () => {
  it("replays the stored 201 for the same key and identical multipart payload", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postListing(sellerSession, listingForm(categoryId), { key });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CreateListingBody;
    const afterFirst = {
      listings: countRows(harness.client, "listings"),
      images: countRows(harness.client, "listing_images"),
      ledger: countRows(harness.client, "ledger_transactions"),
      files: filesUnderUploads(),
    };

    const second = await postListing(sellerSession, listingForm(categoryId), { key });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as CreateListingBody;
    expect(secondBody).toEqual(firstBody);

    expect(countRows(harness.client, "listings")).toBe(afterFirst.listings);
    expect(countRows(harness.client, "listing_images")).toBe(afterFirst.images);
    expect(countRows(harness.client, "ledger_transactions")).toBe(afterFirst.ledger);
    expect(filesUnderUploads()).toEqual(afterFirst.files);
  });

  it("accepts the idempotency key as a form field and replays it", async () => {
    const key = harness.crypto.randomUuid();
    const firstForm = listingForm(categoryId);
    firstForm.set("idempotency_key", key);
    const first = await postListing(sellerSession, firstForm, { key: null });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CreateListingBody;

    const secondForm = listingForm(categoryId);
    secondForm.set("idempotency_key", key);
    const second = await postListing(sellerSession, secondForm, { key: null });
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(firstBody);
    expect(countRows(harness.client, "listings")).toBe(1);
  });

  it("rejects the same key with different text fields as 409 IDEMPOTENCY_CONFLICT", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postListing(sellerSession, listingForm(categoryId), { key });
    expect(first.status).toBe(201);

    const response = await postListing(
      sellerSession,
      listingForm(categoryId, { title: "Un autre vélo de ville" }),
      { key },
    );
    await expectError(response, 409, "IDEMPOTENCY_CONFLICT");
    expect(countRows(harness.client, "listings")).toBe(1);
  });

  it("rejects the same key with different image bytes as 409 IDEMPOTENCY_CONFLICT", async () => {
    const key = harness.crypto.randomUuid();
    const first = await postListing(sellerSession, listingForm(categoryId), { key });
    expect(first.status).toBe(201);

    const response = await postListing(
      sellerSession,
      listingForm(categoryId, {
        images: [imageFile(PNG_BYTES, "autre.png", "image/png")],
      }),
      { key },
    );
    await expectError(response, 409, "IDEMPOTENCY_CONFLICT");
    expect(countRows(harness.client, "listings")).toBe(1);
  });

  it("rejects a missing or malformed key with 422 and no side effects", async () => {
    const missing = await postListing(sellerSession, listingForm(categoryId), { key: null });
    await expectError(missing, 422, "VALIDATION_ERROR");

    const malformed = await postListing(sellerSession, listingForm(categoryId), {
      key: "not-a-uuid",
    });
    await expectError(malformed, 422, "VALIDATION_ERROR");

    expect(countRows(harness.client, "listings")).toBe(0);
    expect(filesUnderUploads()).toEqual([]);
  });
});

describe("POST /api/v1/listings auth", () => {
  it("returns 401 UNAUTHENTICATED to anonymous requests", async () => {
    const csrf = await fetchCsrf(harness.app);
    const response = await postListing(null, listingForm(categoryId), {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
    });

    await expectError(response, 401, "UNAUTHENTICATED");
    expect(countRows(harness.client, "listings")).toBe(0);
    expect(filesUnderUploads()).toEqual([]);
  });

  it("returns 403 EMAIL_NOT_VERIFIED to an unverified user", async () => {
    const unverified = createUnverifiedUser(harness.client, {
      email: "listing-unverified@example.com",
    });
    const session = createAuthSession(harness, unverified);

    await expectError(
      await postListing(session, listingForm(categoryId)),
      403,
      "EMAIL_NOT_VERIFIED",
    );
    expect(countRows(harness.client, "listings")).toBe(0);
  });

  it("returns 403 KYC_REQUIRED to a verified user without approved KYC", async () => {
    const noKyc = createUser(harness.client, {
      email: "listing-no-kyc@example.com",
      emailVerifiedAt: harness.clock.now(),
      kycStatus: "PENDING",
    });
    const session = createAuthSession(harness, noKyc);

    await expectError(await postListing(session, listingForm(categoryId)), 403, "KYC_REQUIRED");
    expect(countRows(harness.client, "listings")).toBe(0);
  });
});

describe("GET /api/v1/listings", () => {
  it("returns only ACTIVE listings with the contracted summary shape", async () => {
    const active = addListing({
      title: "Annonce active visible",
      priceDropEnabled: 1,
      initialAskAm: 50_000,
      askAm: 48_000,
      minOfferAm: 25_000,
    });
    addListing({ title: "Annonce en pause", status: "PAUSED" });
    addListing({ title: "Annonce vendue", status: "SOLD" });
    addListing({ title: "Annonce expirée", status: "EXPIRED" });
    addListing({ title: "Annonce retirée", status: "REMOVED" });

    harness.client.db
      .insert(listingImages)
      .values([
        {
          id: "img_second",
          listingId: active.id,
          path: "listings/22222222-2222-4222-8222-222222222222.png",
          mime: "image/png",
          sizeBytes: 16,
          sortOrder: 1,
        },
        {
          id: "img_first",
          listingId: active.id,
          path: "listings/11111111-1111-4111-8111-111111111111.jpg",
          mime: "image/jpeg",
          sizeBytes: 12,
          sortOrder: 0,
        },
      ])
      .run();

    const body = await getListings();
    expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(1);
    expect(body.data).toHaveLength(1);

    const summary = body.data[0];
    expect(summary).toBeDefined();
    if (summary === undefined) {
      return;
    }
    expectListingSummaryShape(summary);
    expect(summary.id).toBe(active.id);
    expect(summary.status).toBe("ACTIVE");
    expect(summary.seller).toEqual({ id: seller.id, name: seller.name });
    expect(summary.category).toMatchObject({
      id: "cat_electronique",
      slug: "electronique",
      name_fr: "Électronique",
    });
    expect(summary.price_drop_count).toBe(20);
    expect(summary.image).toMatchObject({
      id: "img_first",
      url: "/media/listings/11111111-1111-4111-8111-111111111111.jpg",
      mime: "image/jpeg",
      size_bytes: 12,
      sort_order: 0,
    });
  });

  it("returns a null image when the listing has no image", async () => {
    addListing({ title: "Annonce sans image" });
    const body = await getListings();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.image).toBeNull();
  });

  it("searches title and description substrings, case-insensitively for plain ASCII", async () => {
    addListing({
      title: "Appareil photo vintage",
      description: "Un appareil photo argentique en excellent état.",
    });
    addListing({
      title: "Vélo de ville",
      description: "Vélo révisé avec panier avant et freins neufs.",
    });
    addListing({
      title: "Cafetière italienne",
      description: "Cafetière en aluminium pour six tasses, jamais utilisée.",
    });

    const expectations: ReadonlyArray<readonly [string, string]> = [
      ["?q=APPAREIL", "Appareil photo vintage"],
      ["?q=ville", "Vélo de ville"],
      ["?q=ARGENTIQUE", "Appareil photo vintage"],
      ["?q=JAMAIS", "Cafetière italienne"],
    ];
    for (const [query, title] of expectations) {
      const body = await getListings(query);
      expect(body.total).toBe(1);
      expect(body.data.map((item) => item.title)).toEqual([title]);
    }

    const empty = await getListings("?q=introuvable");
    expect(empty.total).toBe(0);
    expect(empty.data).toEqual([]);
  });

  it("combines category, condition, and city filters with AND", async () => {
    const modeNewCasablanca = addListing({
      title: "Sac en cuir neuf",
      category: "cat_mode",
      condition: "NEUF",
      city: "Casablanca",
      askAm: 20_000,
      minOfferAm: 10_000,
    });
    const modeUsedRabat = addListing({
      title: "Manteau en laine",
      category: "cat_mode",
      condition: "USAGE",
      city: "Rabat",
      askAm: 30_000,
      minOfferAm: 15_000,
    });
    const maisonNewCasablanca = addListing({
      title: "Lampe de salon",
      category: "cat_maison",
      condition: "NEUF",
      city: "Casablanca",
      askAm: 40_000,
      minOfferAm: 20_000,
    });
    addListing({
      title: "Téléphone ancien",
      category: "cat_electronique",
      condition: "BON_ETAT",
      city: "Casablanca",
      askAm: 50_000,
      minOfferAm: 25_000,
    });

    expect((await getListings("?category=mode")).data.map((item) => item.id).sort()).toEqual(
      [modeNewCasablanca.id, modeUsedRabat.id].sort(),
    );
    expect(
      (await getListings("?category=mode&condition=NEUF")).data.map((item) => item.id),
    ).toEqual([modeNewCasablanca.id]);
    expect((await getListings("?category=mode&city=Rabat")).data.map((item) => item.id)).toEqual([
      modeUsedRabat.id,
    ]);
    expect(
      (await getListings("?condition=NEUF&city=Casablanca")).data.map((item) => item.id).sort(),
    ).toEqual([modeNewCasablanca.id, maisonNewCasablanca.id].sort());
    expect(
      (await getListings("?category=mode&condition=NEUF&city=Casablanca")).data.map(
        (item) => item.id,
      ),
    ).toEqual([modeNewCasablanca.id]);
  });

  it("applies inclusive minimum and maximum ask filters in minor units", async () => {
    const low = addListing({ title: "Petit prix", askAm: 10_000, minOfferAm: 5_000 });
    const middle = addListing({ title: "Prix moyen", askAm: 20_000, minOfferAm: 10_000 });
    const high = addListing({ title: "Prix élevé", askAm: 30_000, minOfferAm: 15_000 });

    const atLeast = await getListings("?min=20000&sort=price_asc");
    expect(atLeast.data.map((item) => item.id)).toEqual([middle.id, high.id]);

    const atMost = await getListings("?max=20000&sort=price_asc");
    expect(atMost.data.map((item) => item.id)).toEqual([low.id, middle.id]);

    const exact = await getListings("?min=20000&max=20000");
    expect(exact.data.map((item) => item.id)).toEqual([middle.id]);
  });

  it("sorts by newest, price ascending, and price descending with a deterministic id tie-break", async () => {
    const oldest = addListing({
      title: "La plus ancienne",
      askAm: 30_000,
      minOfferAm: 15_000,
      createdAt: 1_000,
    });
    const middle = addListing({
      title: "La deuxième",
      askAm: 10_000,
      minOfferAm: 5_000,
      createdAt: 2_000,
    });
    const newest = addListing({
      title: "La plus récente",
      askAm: 20_000,
      minOfferAm: 10_000,
      createdAt: 5_000,
    });

    expect((await getListings("?sort=newest")).data.map((item) => item.id)).toEqual([
      newest.id,
      middle.id,
      oldest.id,
    ]);
    expect((await getListings("?sort=price_asc")).data.map((item) => item.id)).toEqual([
      middle.id,
      newest.id,
      oldest.id,
    ]);
    expect((await getListings("?sort=price_desc")).data.map((item) => item.id)).toEqual([
      oldest.id,
      newest.id,
      middle.id,
    ]);

    const tieZ = addListing({
      id: "listing_tie_z",
      title: "Égalité Z",
      askAm: 20_000,
      minOfferAm: 10_000,
      createdAt: 4_000,
    });
    const tieA = addListing({
      id: "listing_tie_a",
      title: "Égalité A",
      askAm: 20_000,
      minOfferAm: 10_000,
      createdAt: 4_000,
    });

    expect(
      (await getListings("?sort=price_asc&min=20000&max=20000")).data.map((item) => item.id),
    ).toEqual([newest.id, tieA.id, tieZ.id]);
    expect(
      (await getListings("?sort=price_desc&min=20000&max=20000")).data.map((item) => item.id),
    ).toEqual([newest.id, tieA.id, tieZ.id]);
    expect(
      (await getListings("?sort=newest&min=20000&max=20000")).data.map((item) => item.id),
    ).toEqual([newest.id, tieA.id, tieZ.id]);
  });

  it("paginates with the default page and limit and reports the total", async () => {
    const base = 1_000_000;
    for (let index = 0; index < 23; index += 1) {
      addListing({
        title: `Annonce paginée ${index}`,
        askAm: 20_000 + index * 100,
        minOfferAm: 10_000,
        createdAt: base - index * 1_000,
      });
    }

    const first = await getListings();
    expect(first.page).toBe(1);
    expect(first.limit).toBe(20);
    expect(first.total).toBe(23);
    expect(first.data).toHaveLength(20);

    const second = await getListings("?page=2&limit=10");
    expect(second.page).toBe(2);
    expect(second.limit).toBe(10);
    expect(second.total).toBe(23);
    expect(second.data).toHaveLength(10);

    const third = await getListings("?page=3&limit=10");
    expect(third.page).toBe(3);
    expect(third.limit).toBe(10);
    expect(third.total).toBe(23);
    expect(third.data).toHaveLength(3);

    const ids = [...first.data, ...second.data, ...third.data].map((item) => item.id);
    expect(new Set(ids).size).toBe(23);

    const maximum = await getListings("?limit=50");
    expect(maximum.limit).toBe(50);
    expect(maximum.data).toHaveLength(23);
  });

  const invalidQueries: ReadonlyArray<readonly [string, string]> = [
    ["lowercase condition", "?condition=neuf"],
    ["unknown condition", "?condition=AUTRE"],
    ["unknown sort", "?sort=oldest"],
    ["sort injection", "?sort=newest%3Bdrop"],
    ["negative min", "?min=-1"],
    ["non-numeric min", "?min=abc"],
    ["fractional max", "?max=100.5"],
    ["negative max", "?max=-100"],
    ["page zero", "?page=0"],
    ["non-numeric page", "?page=x"],
    ["limit zero", "?limit=0"],
    ["limit above 50", "?limit=51"],
    ["non-numeric limit", "?limit=abc"],
  ];

  it.each(invalidQueries)("rejects an invalid query: %s", async (_label, query) => {
    await expectError(
      await request(harness.app, `/api/v1/listings${query}`),
      422,
      "VALIDATION_ERROR",
    );
  });
});

describe("GET /api/v1/listings/:id", () => {
  it.each(["ACTIVE", "PAUSED", "SOLD", "EXPIRED"] as const)(
    "returns the public detail for a %s listing",
    async (status) => {
      const listing = addListing({ title: `Annonce ${status}`, status });

      const response = await request(harness.app, `/api/v1/listings/${listing.id}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as ListingDetailBody;
      expectListingDetailShape(body.data);
      expect(body.data.id).toBe(listing.id);
      expect(body.data.status).toBe(status);
      expect(body.data.seller_id).toBe(seller.id);
    },
  );

  it("returns 404 for REMOVED and unknown listings", async () => {
    const removed = addListing({ status: "REMOVED" });

    await expectError(
      await request(harness.app, `/api/v1/listings/${removed.id}`),
      404,
      "NOT_FOUND",
    );
    await expectError(
      await request(harness.app, "/api/v1/listings/listing_missing"),
      404,
      "NOT_FOUND",
    );
  });

  it("never exposes offers, buyers, addresses, documents, or seller email", async () => {
    const listing = addListing({ title: "Annonce publique privée" });
    const offer = createOffer(harness.client, { listing });
    const before = getWalletBalances(harness.client, seller.id);

    const response = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListingDetailBody;
    expectListingDetailShape(body.data);

    const serialized = JSON.stringify(body.data);
    expect(serialized).not.toContain(offer.id);
    expect(serialized).not.toContain(offer.buyerId);
    expect(serialized).not.toContain("buyer");
    expect(serialized).not.toContain("offer_amount");
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("document.jpg");
    expect(serialized).not.toContain(seller.email);
    expect(body.data).not.toHaveProperty("offers");
    expect(getWalletBalances(harness.client, seller.id)).toEqual(before);
  });

  it("computes the price-drop count and returns images ordered by sort order", async () => {
    const listing = addListing({
      title: "Annonce avec remise",
      initialAskAm: 50_000,
      askAm: 48_000,
      minOfferAm: 25_000,
    });
    harness.client.db
      .insert(listingImages)
      .values([
        {
          id: "img_late",
          listingId: listing.id,
          path: "listings/33333333-3333-4333-8333-333333333333.webp",
          mime: "image/webp",
          sizeBytes: 16,
          sortOrder: 2,
        },
        {
          id: "img_early",
          listingId: listing.id,
          path: "listings/44444444-4444-4444-8444-444444444444.jpg",
          mime: "image/jpeg",
          sizeBytes: 12,
          sortOrder: 0,
        },
      ])
      .run();

    const response = await request(harness.app, `/api/v1/listings/${listing.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListingDetailBody;
    expect(body.data.price_drop_count).toBe(20);
    expect(body.data.images.map((image) => image.id)).toEqual(["img_early", "img_late"]);
  });

  it("aggregates seller rating and review count from reviews", async () => {
    const buyer = createKycUser(harness.client, { email: "listing-review-buyer@example.com" });
    const sold = addListing({ title: "Annonce vendue et notée", status: "SOLD" });
    const order = createOrder(harness.client, { listing: sold, buyer, status: "COMPLETED" });
    harness.client.db
      .insert(reviews)
      .values({
        id: "review_0001",
        orderId: order.id,
        buyerId: buyer.id,
        sellerId: seller.id,
        rating: 4,
        comment: "Très bon vendeur.",
      })
      .run();
    const active = addListing({ title: "Annonce active notée" });

    const response = await request(harness.app, `/api/v1/listings/${active.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListingDetailBody;
    expect(body.data.seller.rating).toBe(4);
    expect(body.data.seller.review_count).toBe(1);
  });
});

describe("GET /api/v1/sellers/:id", () => {
  it("returns the public seller profile with only ACTIVE listings and public fields", async () => {
    addListing({
      title: "Active la plus récente",
      status: "ACTIVE",
      createdAt: 3_000,
    });
    addListing({
      title: "Active intermédiaire",
      status: "ACTIVE",
      createdAt: 2_000,
    });
    addListing({
      title: "Active la plus ancienne",
      status: "ACTIVE",
      createdAt: 1_000,
    });
    addListing({ title: "Vendue", status: "SOLD", createdAt: 4_000 });
    addListing({ title: "En pause", status: "PAUSED" });
    addListing({ title: "Expirée", status: "EXPIRED" });
    addListing({ title: "Retirée", status: "REMOVED" });

    const response = await request(harness.app, `/api/v1/sellers/${seller.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as SellerProfileBody;

    expect(Object.keys(body).sort()).toEqual(["data", "limit", "listings", "page", "total"]);
    expect(Object.keys(body.data).sort()).toEqual(PROFILE_KEYS);
    expect(body.data).toEqual({
      id: seller.id,
      name: seller.name,
      member_since: seller.createdAt,
      rating: null,
      review_count: 0,
      active_listing_count: 3,
      sold_count: 1,
    });
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(3);
    expect(body.listings).toHaveLength(3);
    for (const summary of body.listings) {
      expectListingSummaryShape(summary);
      expect(summary.status).toBe("ACTIVE");
      expect(summary.seller).toEqual({ id: seller.id, name: seller.name });
    }

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(seller.email);
    expect(serialized).not.toContain('"role"');
    expect(serialized).not.toContain('"kyc"');
    expect(serialized).not.toContain('"ledger"');
    expect(serialized).not.toContain('"address"');
    expect(serialized).not.toContain('"document"');
  });

  it("paginates the seller's ACTIVE listings", async () => {
    addListing({ title: "Active A", createdAt: 3_000 });
    addListing({ title: "Active B", createdAt: 2_000 });
    addListing({ title: "Active C", createdAt: 1_000 });

    const first = await request(harness.app, `/api/v1/sellers/${seller.id}?page=1&limit=2`);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as SellerProfileBody;
    expect(firstBody.page).toBe(1);
    expect(firstBody.limit).toBe(2);
    expect(firstBody.total).toBe(3);
    expect(firstBody.listings).toHaveLength(2);

    const second = await request(harness.app, `/api/v1/sellers/${seller.id}?page=2&limit=2`);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as SellerProfileBody;
    expect(secondBody.page).toBe(2);
    expect(secondBody.limit).toBe(2);
    expect(secondBody.total).toBe(3);
    expect(secondBody.listings).toHaveLength(1);

    const ids = [...firstBody.listings, ...secondBody.listings].map((summary) => summary.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("returns 404 for an unknown seller", async () => {
    await expectError(await request(harness.app, "/api/v1/sellers/user_missing"), 404, "NOT_FOUND");
  });
});

describe("listing.service listForSeller", () => {
  it("returns every status for only the seller, newest first", async () => {
    const otherSeller = createKycUser(harness.client, {
      email: "listing-other-seller@example.com",
    });
    const statuses = ["ACTIVE", "PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const;
    const created = statuses.map((status, index) =>
      addListing({
        title: `Annonce ${status}`,
        status,
        createdAt: 10_000 + index * 1_000,
      }),
    );
    const other = createListingRow(harness.client, {
      seller: otherSeller,
      category: categoryId,
      title: "Annonce d'un autre vendeur",
      createdAt: 20_000,
    });

    const factory = await loadListingService();
    const service = factory({
      client: harness.client,
      clock: harness.clock,
      config: harness.config,
    });
    const result = service.listForSeller(seller.id);

    expect(result).toHaveLength(5);
    expect(result.map((listing) => listing.id)).toEqual(
      created.map((listing) => listing.id).reverse(),
    );
    expect(result.map((listing) => listing.status)).toEqual([
      "REMOVED",
      "EXPIRED",
      "SOLD",
      "PAUSED",
      "ACTIVE",
    ]);
    for (const listing of result) {
      expectListingDetailShape(listing);
      expect(listing.seller_id).toBe(seller.id);
      expect(listing.id).not.toBe(other.id);
    }
  });

  it("returns an empty array for a seller without listings", async () => {
    const emptySeller = createKycUser(harness.client, { email: "listing-empty@example.com" });
    const factory = await loadListingService();
    const service = factory({
      client: harness.client,
      clock: harness.clock,
      config: harness.config,
    });

    expect(service.listForSeller(emptySeller.id)).toEqual([]);
  });
});
