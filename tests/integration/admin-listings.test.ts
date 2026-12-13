import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  createAdmin,
  createAuthSession,
  createKycUser,
  createListingImage,
  createListing as createListingRow,
  createTestHttpApp,
  DAY_MS,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// GET /api/v1/admin/listings contract (manager-pinned, docs/API.md §6 + §14):
// - Admin only (authz matrix lives in tests/security/admin-listings-authz.test.ts).
//   Query status in {active, paused, sold, expired, removed} (lowercase labels;
//   invalid such as "bogus" or uppercase "ACTIVE" -> 422 VALIDATION_ERROR) and
//   page/limit (defaults 1/20, maximum 50; invalid -> 422). No other filters pinned.
// - Response 200 { data, page, limit, total } ordered created_at DESC, id ASC
//   (listForSeller precedent), covering every listing status when unfiltered.
// - Items use the SAME DTO shape as public GET /api/v1/listings items
//   (ListingSummary: single image, seller exactly { id, name }, uppercase stored
//   status), asserted by deep equality against the public item for the same ACTIVE
//   listing — the admin-users detail listings precedent.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions
// and the injected clock. No domain, service, or database mock. Listings in every
// status are direct-status factory rows as preconditions, the established pattern
// in tests/integration/listings.test.ts; the behaviour under test is the admin list
// read itself (filtering, ordering, pagination, DTO mapping).

const ADMIN_LISTINGS_PATH = "/api/v1/admin/listings";
const CATEGORY_ID = "cat_electronique";

const DB_STATUSES = ["ACTIVE", "PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const;
type DbStatus = (typeof DB_STATUSES)[number];

const STATUS_CASES = [
  ["active", "ACTIVE"],
  ["paused", "PAUSED"],
  ["sold", "SOLD"],
  ["expired", "EXPIRED"],
  ["removed", "REMOVED"],
] as const;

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
const SUMMARY_SELLER_KEYS = ["id", "name"];

type ListingImageDto = {
  id: string;
  url: string;
  mime: string;
  size_bytes: number;
  sort_order: number;
};

type ListingSummary = {
  id: string;
  seller_id: string;
  category: { id: string; slug: string; name_fr: string };
  title: string;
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
  image: ListingImageDto | null;
  seller: { id: string; name: string };
};

type AdminListingsBody = {
  data: ListingSummary[];
  page: number;
  limit: number;
  total: number;
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;
let adminSession: AuthSessionCookies;
let seller: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);

  const admin = createAdmin(harness.client, { email: "admin-listings-admin@example.com" });
  adminSession = createAuthSession(harness, admin);

  seller = createKycUser(harness.client, { email: "admin-listings-seller@example.com" });
});

afterEach(() => {
  harness.cleanup();
});

async function expectError(
  response: Response,
  status: number,
  code: string,
  label?: string,
): Promise<ErrorEnvelope> {
  expect(response.status, label).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId, label).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(Object.keys(body), label).toEqual(["error"]);
  expect(body.error.code, label).toBe(code);
  expect(body.error.request_id, label).toBe(requestId);
  expect(body.error.details, label).toEqual({});
  expect(typeof body.error.message, label).toBe("string");
  expect(body.error.message.length, label).toBeGreaterThan(0);
  expect(body, label).not.toHaveProperty("data");
  return body;
}

function addListing(overrides: Partial<Parameters<typeof createListingRow>[1]> = {}): ListingRow {
  return createListingRow(harness.client, {
    seller,
    category: CATEGORY_ID,
    expiresAt: harness.clock.now() + 30 * DAY_MS,
    ...overrides,
  });
}

/**
 * Seed `perStatus` listings in every status with strictly increasing created_at,
 * returned grouped by stored (uppercase) DB status in creation order. Direct-status
 * factory rows are the precondition pattern of tests/integration/listings.test.ts.
 */
function seedAllStatuses(perStatus: number): Map<DbStatus, ListingRow[]> {
  const byStatus = new Map<DbStatus, ListingRow[]>();
  let sequence = 0;
  for (const status of DB_STATUSES) {
    const rows: ListingRow[] = [];
    for (let index = 0; index < perStatus; index += 1) {
      sequence += 1;
      rows.push(
        addListing({
          title: `Annonce admin ${status} ${index + 1}`,
          status,
          createdAt: 10_000 + sequence * 1_000,
        }),
      );
    }
    byStatus.set(status, rows);
  }
  return byStatus;
}

async function getAdminListings(query = ""): Promise<AdminListingsBody> {
  const response = await request(harness.app, `${ADMIN_LISTINGS_PATH}${query}`, {
    cookies: adminSession.cookies,
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as AdminListingsBody;
  expect(Object.keys(body).sort()).toEqual(["data", "limit", "page", "total"]);
  return body;
}

function expectSummaryShape(item: ListingSummary): void {
  expect(Object.keys(item).sort()).toEqual(SUMMARY_KEYS);
  expect(Object.keys(item.category).sort()).toEqual(CATEGORY_KEYS);
  expect(Object.keys(item.seller).sort()).toEqual(SUMMARY_SELLER_KEYS);
  expect(item.seller).toEqual({ id: seller.id, name: seller.name });
  expect(item).not.toHaveProperty("description");
  expect(item).not.toHaveProperty("images");
  if (item.image !== null) {
    expect(Object.keys(item.image).sort()).toEqual(IMAGE_KEYS);
  }
}

describe("GET /api/v1/admin/listings unfiltered", () => {
  it("returns every status with the exact total, newest first", async () => {
    const byStatus = seedAllStatuses(1);
    const seeded = DB_STATUSES.map(
      (status) => (byStatus.get(status) as ListingRow[])[0] as ListingRow,
    );

    const body = await getAdminListings();

    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(5);
    expect(body.data).toHaveLength(5);
    // created_at DESC: seeded ACTIVE..REMOVED in ascending created_at order.
    expect(body.data.map((item) => item.id)).toEqual(seeded.map((row) => row.id).reverse());
    expect(body.data.map((item) => item.status)).toEqual([
      "REMOVED",
      "EXPIRED",
      "SOLD",
      "PAUSED",
      "ACTIVE",
    ]);
    for (const item of body.data) {
      expectSummaryShape(item);
    }
  });

  it("breaks created_at ties by id ascending", async () => {
    const tieZ = addListing({
      id: "admin_listing_tie_z",
      title: "Annonce égalité Z",
      status: "ACTIVE",
      createdAt: 20_000,
    });
    const tieA = addListing({
      id: "admin_listing_tie_a",
      title: "Annonce égalité A",
      status: "PAUSED",
      createdAt: 20_000,
    });
    const older = addListing({
      title: "Annonce plus ancienne",
      status: "SOLD",
      createdAt: 10_000,
    });

    const body = await getAdminListings();

    expect(body.total).toBe(3);
    expect(body.data.map((item) => item.id)).toEqual([tieA.id, tieZ.id, older.id]);
  });
});

describe("GET /api/v1/admin/listings status filter", () => {
  it.each(STATUS_CASES)("status=%s returns exactly its %s rows", async (label, dbStatus) => {
    const byStatus = seedAllStatuses(2);
    const expected = byStatus.get(dbStatus) as ListingRow[];

    const body = await getAdminListings(`?status=${label}`);

    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(2);
    expect(body.data).toHaveLength(2);
    // Newest first within the filtered status.
    expect(body.data.map((item) => item.id)).toEqual(expected.map((row) => row.id).reverse());
    for (const item of body.data) {
      expect(item.status).toBe(dbStatus);
      expectSummaryShape(item);
    }
  });

  it.each(["bogus", "ACTIVE"] as const)(
    "rejects invalid status %s with 422 VALIDATION_ERROR",
    async (status) => {
      seedAllStatuses(1);

      await expectError(
        await request(harness.app, `${ADMIN_LISTINGS_PATH}?status=${status}`, {
          cookies: adminSession.cookies,
        }),
        422,
        "VALIDATION_ERROR",
        `status=${status}`,
      );
    },
  );
});

describe("GET /api/v1/admin/listings pagination", () => {
  it("paginates disjoint pages covering every row with the exact total", async () => {
    const byStatus = seedAllStatuses(1);
    const expectedNewestFirst = DB_STATUSES.map(
      (status) => (byStatus.get(status) as ListingRow[])[0] as ListingRow,
    )
      .map((row) => row.id)
      .reverse();

    const first = await getAdminListings("?page=1&limit=2");
    const second = await getAdminListings("?page=2&limit=2");
    const third = await getAdminListings("?page=3&limit=2");

    for (const [body, page] of [
      [first, 1],
      [second, 2],
      [third, 3],
    ] as const) {
      expect(body.page).toBe(page);
      expect(body.limit).toBe(2);
      expect(body.total).toBe(5);
    }
    expect(first.data).toHaveLength(2);
    expect(second.data).toHaveLength(2);
    expect(third.data).toHaveLength(1);

    const concatenated = [...first.data, ...second.data, ...third.data].map((item) => item.id);
    expect(concatenated).toEqual(expectedNewestFirst);
    expect(new Set(concatenated).size).toBe(5);

    const maximum = await getAdminListings("?limit=50");
    expect(maximum.page).toBe(1);
    expect(maximum.limit).toBe(50);
    expect(maximum.total).toBe(5);
    expect(maximum.data.map((item) => item.id)).toEqual(expectedNewestFirst);
  });

  it.each([
    ["page zero", "?page=0"],
    ["non-numeric page", "?page=x"],
    ["limit zero", "?limit=0"],
    ["limit above 50", "?limit=51"],
    ["non-numeric limit", "?limit=abc"],
  ] as const)("rejects %s with 422 VALIDATION_ERROR", async (label, query) => {
    await expectError(
      await request(harness.app, `${ADMIN_LISTINGS_PATH}${query}`, {
        cookies: adminSession.cookies,
      }),
      422,
      "VALIDATION_ERROR",
      label,
    );
  });
});

describe("GET /api/v1/admin/listings DTO equality with the public list", () => {
  it("deep-equals the public GET /listings item for the same ACTIVE listing", async () => {
    const active = addListing({
      title: "Annonce active DTO admin",
      status: "ACTIVE",
      createdAt: 20_000,
      askAm: 48_000,
      initialAskAm: 50_000,
      minOfferAm: 25_000,
      priceDropEnabled: 1,
      offerCount: 2,
    });
    createListingImage(harness.client, {
      id: "img_admin_dto",
      listing: active,
      path: "listings/11111111-1111-4111-8111-111111111111.jpg",
      mime: "image/jpeg",
      sizeBytes: 12,
      sortOrder: 0,
    });

    const publicResponse = await request(harness.app, "/api/v1/listings?limit=50");
    expect(publicResponse.status).toBe(200);
    const publicBody = (await publicResponse.json()) as AdminListingsBody;
    const publicItem = publicBody.data.find((item) => item.id === active.id);
    if (publicItem === undefined) {
      throw new Error("expected the ACTIVE listing in the public list");
    }

    const body = await getAdminListings("?status=active");
    expect(body.total).toBe(1);
    const adminItem = body.data.find((item) => item.id === active.id);
    if (adminItem === undefined) {
      throw new Error("expected the ACTIVE listing in the admin list");
    }

    expectSummaryShape(adminItem);
    expect(adminItem.image).not.toBeNull();
    expect(adminItem.seller).toEqual(publicItem.seller);
    expect(adminItem).toEqual(publicItem);
  });
});

describe("GET /api/v1/admin/listings empty database", () => {
  it("returns data=[] and total=0 with no listings seeded", async () => {
    const body = await getAdminListings();

    expect(body).toEqual({ data: [], page: 1, limit: 20, total: 0 });
  });
});
