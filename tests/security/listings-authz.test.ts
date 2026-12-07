import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createCategory,
  createKycUser,
  createListing as createListingRow,
  createSuspendedUser,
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
import { postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M4-03/M4-04 listings security contract (manager-defined, PLAN.md §9, §10;
// docs/API.md §1.7, §1.8, §6, §14; docs/TESTING.md §5, §6.4, §6.5, §6.6):
// - Create, image upload, and image delete are KYC-owner endpoints. Anonymous -> 401,
//   suspended -> 401 (session revoked), unverified -> 403 EMAIL_NOT_VERIFIED, missing
//   KYC -> 403 KYC_REQUIRED, another seller -> 403 FORBIDDEN, admin without KYC ->
//   KYC_REQUIRED, admin with KYC on another seller's listing -> 403 FORBIDDEN.
// - Every mutation requires the session CSRF token; missing, wrong, cross-origin, or
//   another session's token -> 403 CSRF_INVALID with no side effects.
// - SQL injection payloads in the public `q` search and filters stay data: the
//   listings table remains intact and no row leaks through the injection.
// - Stored XSS payloads in listing text, seller name, and category name round-trip as
//   JSON strings without server errors.
//
// Tests use the real Hono app, real services, real temporary SQLite, real ledger, real
// files, real sessions, and the injected clock. No domain, service, or database mock.

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type ListingDetail = {
  id: string;
  seller_id: string;
  title: string;
  description: string;
  category: { id: string; slug: string; name_fr: string };
  seller: {
    id: string;
    name: string;
    rating: number | null;
    review_count: number;
    member_since: number;
  };
};

type CreateListingBody = {
  data: { listing: ListingDetail; fee_am: number; transaction_id: string };
};

type ImageBody = {
  data: { id: string; url: string; mime: string; size_bytes: number; sort_order: number };
};

type CallAuth = {
  session: AuthSessionCookies | null;
  cookies?: Record<string, string | undefined>;
  csrf?: string | null;
  origin?: string;
};

let harness: TestHttpApp;
let categoryId: string;
let owner: UserRow;
let ownerSession: AuthSessionCookies;
let other: UserRow;
let otherSession: AuthSessionCookies;
let listing: ListingRow;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
  categoryId = "cat_electronique";
  owner = createKycUser(harness.client, { email: "security-listings-owner@example.com" });
  ownerSession = createAuthSession(harness, owner);
  postWelcomeBonus(harness.client, owner.id, 100_000);
  postBuyAmSetup(harness.client, owner.id, 50_000);
  other = createKycUser(harness.client, { email: "security-listings-other@example.com" });
  otherSession = createAuthSession(harness, other);
  listing = createListingRow(harness.client, { seller: owner });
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

function sideEffects(): {
  listings: number;
  images: number;
  ledger: number;
  files: string[];
} {
  return {
    listings: countRows(harness.client, "listings"),
    images: countRows(harness.client, "listing_images"),
    ledger: countRows(harness.client, "ledger_transactions"),
    files: filesUnderUploads(),
  };
}

function imageFile(bytes: Uint8Array<ArrayBuffer>, name: string, type: string): File {
  return new File([bytes], name, { type });
}

function setField(form: FormData, name: string, value: string | null | undefined): void {
  if (value === null) {
    form.delete(name);
    return;
  }
  if (value !== undefined) {
    form.set(name, value);
  }
}

function listingForm(formCategoryId: string): FormData {
  const form = new FormData();
  setField(form, "title", "Vélo de ville rénové");
  setField(form, "description", "Vélo de ville rénové avec panier et freins neufs.");
  setField(form, "category_id", formCategoryId);
  setField(form, "condition", "BON_ETAT");
  setField(form, "city", "Casablanca");
  setField(form, "ask_am", "50000");
  setField(form, "min_offer_am", "25000");
  setField(form, "shipping_am", "3000");
  setField(form, "price_drop_enabled", "true");
  setField(form, "duration_days", "14");
  form.append("images", imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg"));
  return form;
}

async function postListing(
  auth: CallAuth,
  form: FormData,
  key: string | null = harness.crypto.randomUuid(),
): Promise<Response> {
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;
  const headers: Record<string, string> = {};
  if (key !== null) {
    headers["Idempotency-Key"] = key;
  }

  return request(harness.app, "/api/v1/listings", {
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    headers,
    form,
  });
}

async function uploadImage(
  listingId: string,
  auth: CallAuth,
  file: File = imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg"),
): Promise<Response> {
  harness.rateLimiter.reset();
  const form = new FormData();
  form.set("image", file);
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;

  return request(harness.app, `/api/v1/listings/${listingId}/images`, {
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    form,
  });
}

async function deleteImage(listingId: string, imageId: string, auth: CallAuth): Promise<Response> {
  const csrf = auth.csrf === undefined ? (auth.session?.csrfToken ?? null) : auth.csrf;
  const cookies = auth.cookies ?? auth.session?.cookies;

  return request(harness.app, `/api/v1/listings/${listingId}/images/${imageId}`, {
    method: "DELETE",
    ...(cookies === undefined ? {} : { cookies }),
    ...(csrf === null ? {} : { csrf }),
    ...(auth.origin === undefined ? {} : { origin: auth.origin }),
  });
}

async function anonAuth(): Promise<CallAuth> {
  const csrf = await fetchCsrf(harness.app);
  return {
    session: null,
    cookies: { [CSRF_COOKIE]: csrf.token },
    csrf: csrf.token,
  };
}

describe("listing create authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, and admin-without-KYC sessions", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "security-listings-suspended@example.com",
    });
    const unverified = createUnverifiedUser(harness.client, {
      email: "security-listings-unverified@example.com",
    });
    const noKyc = createUser(harness.client, {
      email: "security-listings-no-kyc@example.com",
      emailVerifiedAt: harness.clock.now(),
      kycStatus: "PENDING",
    });
    const adminNoKyc = createAdmin(harness.client, {
      email: "security-listings-admin-no-kyc@example.com",
      emailVerifiedAt: harness.clock.now(),
    });

    const cases: ReadonlyArray<readonly [string, CallAuth, number, string]> = [
      ["anonymous", await anonAuth(), 401, "UNAUTHENTICATED"],
      ["suspended", { session: createAuthSession(harness, suspended) }, 401, "UNAUTHENTICATED"],
      [
        "unverified",
        { session: createAuthSession(harness, unverified) },
        403,
        "EMAIL_NOT_VERIFIED",
      ],
      ["non-KYC", { session: createAuthSession(harness, noKyc) }, 403, "KYC_REQUIRED"],
      [
        "admin without KYC",
        { session: createAuthSession(harness, adminNoKyc) },
        403,
        "KYC_REQUIRED",
      ],
    ];

    for (const [label, auth, status, code] of cases) {
      const before = sideEffects();
      const response = await postListing(auth, listingForm(categoryId));
      expect(response.status, label).toBe(status);
      await expectError(response, status, code);
      expect(sideEffects(), label).toEqual(before);
    }
  });

  it("allows a funded KYC seller to create a listing", async () => {
    const before = countRows(harness.client, "listings");
    const response = await postListing({ session: ownerSession }, listingForm(categoryId));
    expect(response.status).toBe(201);
    const body = (await response.json()) as CreateListingBody;
    expect(body.data.listing.seller_id).toBe(owner.id);
    expect(countRows(harness.client, "listings")).toBe(before + 1);
  });
});

describe("listing image authorization matrix", () => {
  it("denies anonymous, suspended, unverified, non-KYC, another seller, and admin", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "security-images-suspended@example.com",
    });
    const unverified = createUnverifiedUser(harness.client, {
      email: "security-images-unverified@example.com",
    });
    const noKyc = createUser(harness.client, {
      email: "security-images-no-kyc@example.com",
      emailVerifiedAt: harness.clock.now(),
      kycStatus: "PENDING",
    });
    const adminWithKyc = createKycUser(harness.client, {
      email: "security-images-admin@example.com",
      role: "ADMIN",
    });

    const cases: ReadonlyArray<readonly [string, CallAuth, number, string]> = [
      ["anonymous", await anonAuth(), 401, "UNAUTHENTICATED"],
      ["suspended", { session: createAuthSession(harness, suspended) }, 401, "UNAUTHENTICATED"],
      [
        "unverified",
        { session: createAuthSession(harness, unverified) },
        403,
        "EMAIL_NOT_VERIFIED",
      ],
      ["non-KYC", { session: createAuthSession(harness, noKyc) }, 403, "KYC_REQUIRED"],
      ["another seller", { session: otherSession }, 403, "FORBIDDEN"],
      ["admin with KYC", { session: createAuthSession(harness, adminWithKyc) }, 403, "FORBIDDEN"],
    ];

    for (const [label, auth, status, code] of cases) {
      const before = sideEffects();
      const response = await uploadImage(listing.id, auth);
      expect(response.status, label).toBe(status);
      await expectError(response, status, code);
      expect(sideEffects(), label).toEqual(before);
    }

    const allowed = await uploadImage(listing.id, { session: ownerSession });
    expect(allowed.status).toBe(201);
    expect(countRows(harness.client, "listing_images")).toBe(1);
  });

  it.each(["anonymous", "suspended", "unverified", "non-KYC", "another seller", "admin"] as const)(
    "denies image deletion as %s and keeps the image",
    async (actor) => {
      const uploaded = await uploadImage(listing.id, { session: ownerSession });
      expect(uploaded.status).toBe(201);
      const image = ((await uploaded.json()) as ImageBody).data;
      const before = sideEffects();

      let auth: CallAuth;
      let status: number;
      let code: string;
      if (actor === "anonymous") {
        auth = await anonAuth();
        status = 401;
        code = "UNAUTHENTICATED";
      } else if (actor === "suspended") {
        const user = createSuspendedUser(harness.client, {
          email: "security-delete-suspended@example.com",
        });
        auth = { session: createAuthSession(harness, user) };
        status = 401;
        code = "UNAUTHENTICATED";
      } else if (actor === "unverified") {
        const user = createUnverifiedUser(harness.client, {
          email: "security-delete-unverified@example.com",
        });
        auth = { session: createAuthSession(harness, user) };
        status = 403;
        code = "EMAIL_NOT_VERIFIED";
      } else if (actor === "non-KYC") {
        const user = createUser(harness.client, {
          email: "security-delete-no-kyc@example.com",
          emailVerifiedAt: harness.clock.now(),
          kycStatus: "REJECTED",
        });
        auth = { session: createAuthSession(harness, user) };
        status = 403;
        code = "KYC_REQUIRED";
      } else if (actor === "another seller") {
        auth = { session: otherSession };
        status = 403;
        code = "FORBIDDEN";
      } else {
        const admin = createKycUser(harness.client, {
          email: "security-delete-admin@example.com",
          role: "ADMIN",
        });
        auth = { session: createAuthSession(harness, admin) };
        status = 403;
        code = "FORBIDDEN";
      }

      const response = await deleteImage(listing.id, image.id, auth);
      expect(response.status, actor).toBe(status);
      await expectError(response, status, code);
      expect(sideEffects(), actor).toEqual(before);
    },
  );
});

describe("listings CSRF enforcement", () => {
  it("rejects listing creation with missing, wrong, cross-origin, or another session CSRF", async () => {
    const initialListings = countRows(harness.client, "listings");
    const createCases: ReadonlyArray<readonly [string, CallAuth, number]> = [
      ["missing", { session: ownerSession, csrf: null }, 403],
      ["wrong", { session: ownerSession, csrf: "wrong-csrf-token" }, 403],
      ["cross-origin", { session: ownerSession, origin: "http://evil.example" }, 403],
      ["another session token", { session: ownerSession, csrf: otherSession.csrfToken }, 403],
    ];

    for (const [label, auth, status] of createCases) {
      const before = sideEffects();
      const response = await postListing(auth, listingForm(categoryId));
      expect(response.status, label).toBe(status);
      await expectError(response, status, "CSRF_INVALID");
      expect(sideEffects(), label).toEqual(before);
    }

    expect(countRows(harness.client, "listings")).toBe(initialListings);
  });

  it("rejects image upload and deletion without CSRF and changes nothing", async () => {
    const uploadBefore = sideEffects();
    await expectError(
      await uploadImage(listing.id, { session: ownerSession, csrf: null }),
      403,
      "CSRF_INVALID",
    );
    expect(sideEffects()).toEqual(uploadBefore);

    const allowed = await uploadImage(listing.id, { session: ownerSession });
    expect(allowed.status).toBe(201);
    const image = ((await allowed.json()) as ImageBody).data;
    const beforeDelete = sideEffects();

    await expectError(
      await deleteImage(listing.id, image.id, { session: ownerSession, csrf: null }),
      403,
      "CSRF_INVALID",
    );
    expect(sideEffects()).toEqual(beforeDelete);
  });
});

describe("listings SQL injection and XSS", () => {
  it("treats SQL injection payloads in the public search as data", async () => {
    createListingRow(harness.client, { seller: owner, title: "Annonce saine numéro un" });
    createListingRow(harness.client, { seller: owner, title: "Annonce saine numéro deux" });
    const beforeCount = countRows(harness.client, "listings");

    const payloads = [
      "' OR 1=1 --",
      "%' OR '1'='1",
      "'; DROP TABLE listings; --",
      '" OR ""="',
      "1; DELETE FROM listings",
    ];

    for (const payload of payloads) {
      const response = await request(
        harness.app,
        `/api/v1/listings?q=${encodeURIComponent(payload)}`,
      );
      expect(response.status, payload).toBe(200);
      const body = (await response.json()) as {
        data: unknown[];
        page: number;
        limit: number;
        total: number;
      };
      expect(body.total, payload).toBe(0);
      expect(body.data, payload).toEqual([]);
    }

    expect(countRows(harness.client, "listings")).toBe(beforeCount);
    const healthy = await request(harness.app, "/api/v1/listings");
    expect(healthy.status).toBe(200);
    const healthyBody = (await healthy.json()) as { total: number };
    expect(healthyBody.total).toBe(beforeCount);
  });

  it("rejects injection in the sort parameter as 422", async () => {
    await expectError(
      await request(
        harness.app,
        `/api/v1/listings?sort=${encodeURIComponent("price_asc; DROP TABLE listings")}`,
      ),
      422,
      "VALIDATION_ERROR",
    );
  });

  it("round-trips stored XSS payloads as JSON without server errors", async () => {
    const xssTitle = '<script>alert("titre")</script>';
    const xssDescription =
      '<img src=x onerror=alert("description")> Achetez cet article maintenant.';
    const xssName = '<script>alert("nom")</script>';
    const xssCategoryName = '<img src=x onerror=alert("categorie")>';

    const xssSeller = createKycUser(harness.client, {
      email: "security-xss-seller@example.com",
      name: xssName,
    });
    postWelcomeBonus(harness.client, xssSeller.id, 50_000);
    postBuyAmSetup(harness.client, xssSeller.id, 10_000);
    const xssSession = createAuthSession(harness, xssSeller);
    const xssCategory = createCategory(harness.client, {
      slug: "xss-category",
      nameFr: xssCategoryName,
    });

    const form = listingForm(xssCategory.id);
    form.set("title", xssTitle);
    form.set("description", xssDescription);
    const response = await postListing({ session: xssSession }, form);
    expect(response.status).toBe(201);

    const body = (await response.json()) as CreateListingBody;
    expect(body.data.listing.title).toBe(xssTitle);
    expect(body.data.listing.description).toBe(xssDescription);
    expect(body.data.listing.seller.name).toBe(xssName);
    expect(body.data.listing.category.name_fr).toBe(xssCategoryName);

    const detailResponse = await request(harness.app, `/api/v1/listings/${body.data.listing.id}`);
    expect(detailResponse.status).toBe(200);
    expect(detailResponse.headers.get("content-type")).toContain("application/json");
    const detail = (await detailResponse.json()) as { data: ListingDetail };
    expect(detail.data.title).toBe(xssTitle);
    expect(detail.data.description).toBe(xssDescription);
    expect(detail.data.seller.name).toBe(xssName);
    expect(detail.data.category.name_fr).toBe(xssCategoryName);

    const listResponse = await request(
      harness.app,
      `/api/v1/listings?q=${encodeURIComponent("Achetez cet article")}`,
    );
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as {
      data: Array<{ id: string; title: string }>;
    };
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      id: body.data.listing.id,
      title: xssTitle,
    });

    const sellerResponse = await request(harness.app, `/api/v1/sellers/${xssSeller.id}`);
    expect(sellerResponse.status).toBe(200);
    const seller = (await sellerResponse.json()) as { data: { name: string } };
    expect(seller.data.name).toBe(xssName);
  });
});
