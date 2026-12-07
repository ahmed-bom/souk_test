import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { categories } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  createAdmin,
  createAuthSession,
  createCategory,
  createKycUser,
  createListing,
  createTestHttpApp,
  request,
  type TestHttpApp,
  UUID_RE,
} from "../helpers/index.js";

// M4-01 categories contract (manager-defined, docs/API.md §5, §14):
// - GET /api/v1/categories is public and returns { data: [{ id, slug, name_fr, sort_order }] }
//   ordered by sort_order ascending then slug ascending.
// - Admin create, update, and delete require an admin session and CSRF.
// - Create defaults sort_order to 0. Update is partial with at least one field.
// - Deleting a category used by a listing is a 409 CONFLICT.
// - Validation is 422 VALIDATION_ERROR; duplicate slugs are 409 CONFLICT; unknown ids 404.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions, real
// CSRF, and the real seed. No domain, service, or database mock.

const SEEDED_CATEGORIES = [
  { slug: "electronique", name_fr: "Électronique", sort_order: 10 },
  { slug: "mode", name_fr: "Mode", sort_order: 20 },
  { slug: "maison", name_fr: "Maison", sort_order: 30 },
  { slug: "sport", name_fr: "Sport", sort_order: 40 },
  { slug: "beaute", name_fr: "Beauté", sort_order: 50 },
  { slug: "collection", name_fr: "Collection", sort_order: 60 },
  { slug: "auto", name_fr: "Auto", sort_order: 70 },
  { slug: "autres", name_fr: "Autres", sort_order: 80 },
] as const;

type CategoryDto = {
  id: string;
  slug: string;
  name_fr: string;
  sort_order: number;
};

type CategoryBody = { data: CategoryDto };
type CategoryListBody = { data: CategoryDto[] };

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);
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

function adminSession(): AuthSessionCookies {
  return createAuthSession(harness, createAdmin(harness.client));
}

async function listCategories(): Promise<CategoryListBody> {
  const response = await request(harness.app, "/api/v1/categories");
  expect(response.status).toBe(200);
  return (await response.json()) as CategoryListBody;
}

async function postCategory(session: AuthSessionCookies, body: unknown): Promise<Response> {
  return request(harness.app, "/api/v1/admin/categories", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    json: body,
  });
}

async function patchCategory(
  session: AuthSessionCookies,
  id: string,
  body: unknown,
): Promise<Response> {
  return request(harness.app, `/api/v1/admin/categories/${id}`, {
    method: "PATCH",
    cookies: session.cookies,
    csrf: session.csrfToken,
    json: body,
  });
}

async function deleteCategory(session: AuthSessionCookies, id: string): Promise<Response> {
  return request(harness.app, `/api/v1/admin/categories/${id}`, {
    method: "DELETE",
    cookies: session.cookies,
    csrf: session.csrfToken,
  });
}

function readCategory(id: string): typeof categories.$inferSelect | undefined {
  return harness.client.db.select().from(categories).where(eq(categories.id, id)).get();
}

function expectCategoryShape(body: CategoryBody): void {
  expect(Object.keys(body)).toEqual(["data"]);
  expect(Object.keys(body.data).sort()).toEqual(["id", "name_fr", "slug", "sort_order"]);
  expect(typeof body.data.id).toBe("string");
  expect(body.data.id.length).toBeGreaterThan(0);
  expect(typeof body.data.slug).toBe("string");
  expect(typeof body.data.name_fr).toBe("string");
  expect(Number.isInteger(body.data.sort_order)).toBe(true);
}

describe("GET /api/v1/categories", () => {
  it("returns the eight seeded French categories in sort order", async () => {
    const response = await request(harness.app, "/api/v1/categories");
    expect(response.status).toBe(200);

    const body = (await response.json()) as CategoryListBody;
    expect(Object.keys(body)).toEqual(["data"]);
    expect(body.data).toHaveLength(SEEDED_CATEGORIES.length);

    for (const item of body.data) {
      expect(Object.keys(item).sort()).toEqual(["id", "name_fr", "slug", "sort_order"]);
      expect(typeof item.id).toBe("string");
      expect(item.id.length).toBeGreaterThan(0);
      expect(Number.isInteger(item.sort_order)).toBe(true);
    }

    expect(
      body.data.map(({ slug, name_fr, sort_order }) => ({ slug, name_fr, sort_order })),
    ).toEqual(SEEDED_CATEGORIES);
  });

  it("orders by sort_order ascending then slug ascending", async () => {
    createCategory(harness.client, {
      id: "cat_alpha",
      slug: "alpha",
      nameFr: "Alpha",
      sortOrder: 5,
    });
    createCategory(harness.client, {
      id: "cat_z_same",
      slug: "z-same",
      nameFr: "Z same",
      sortOrder: 15,
    });
    createCategory(harness.client, {
      id: "cat_a_same",
      slug: "a-same",
      nameFr: "A same",
      sortOrder: 15,
    });

    const body = await listCategories();
    expect(body.data.map((category) => category.slug)).toEqual([
      "alpha",
      "electronique",
      "a-same",
      "z-same",
      "mode",
      "maison",
      "sport",
      "beaute",
      "collection",
      "auto",
      "autres",
    ]);
  });
});

describe("POST /api/v1/admin/categories", () => {
  it("creates a category and returns the created resource", async () => {
    const session = adminSession();
    const response = await postCategory(session, {
      name_fr: "Jardinage",
      slug: "jardinage",
      sort_order: 55,
    });
    expect(response.status).toBe(201);

    const body = (await response.json()) as CategoryBody;
    expectCategoryShape(body);
    expect(body.data).toMatchObject({
      slug: "jardinage",
      name_fr: "Jardinage",
      sort_order: 55,
    });

    const list = await listCategories();
    expect(list.data).toContainEqual(body.data);

    const row = readCategory(body.data.id);
    expect(row).toMatchObject({
      id: body.data.id,
      slug: "jardinage",
      nameFr: "Jardinage",
      sortOrder: 55,
    });
  });

  it("defaults sort_order to 0 when omitted", async () => {
    const session = adminSession();
    const response = await postCategory(session, {
      name_fr: "Jardinage",
      slug: "jardinage",
    });
    expect(response.status).toBe(201);

    const body = (await response.json()) as CategoryBody;
    expectCategoryShape(body);
    expect(body.data).toMatchObject({
      slug: "jardinage",
      name_fr: "Jardinage",
      sort_order: 0,
    });
    expect(readCategory(body.data.id)?.sortOrder).toBe(0);
  });

  it("accepts the name, slug, and sort_order boundary values", async () => {
    const session = adminSession();

    const shortName = await postCategory(session, { name_fr: "Aé", slug: "ae" });
    expect(shortName.status).toBe(201);

    const longName = await postCategory(session, {
      name_fr: "x".repeat(80),
      slug: "nom-long",
    });
    expect(longName.status).toBe(201);

    const longSlug = await postCategory(session, {
      name_fr: "Slug long",
      slug: "a".repeat(64),
    });
    expect(longSlug.status).toBe(201);

    const numericSlug = await postCategory(session, {
      name_fr: "Jardinage 2",
      slug: "jardinage-2",
    });
    expect(numericSlug.status).toBe(201);

    const maxSortOrder = await postCategory(session, {
      name_fr: "Ordre maximum",
      slug: "ordre-maximum",
      sort_order: 1_000_000,
    });
    expect(maxSortOrder.status).toBe(201);
    const maxBody = (await maxSortOrder.json()) as CategoryBody;
    expect(maxBody.data.sort_order).toBe(1_000_000);
  });

  const invalidCreateBodies: ReadonlyArray<readonly [string, unknown]> = [
    ["name shorter than 2 after trim", { name_fr: " A ", slug: "nom-court" }],
    ["missing name", { slug: "sans-nom" }],
    ["name longer than 80", { name_fr: "x".repeat(81), slug: "nom-long" }],
    ["missing slug", { name_fr: "Jardinage" }],
    ["slug shorter than 2", { name_fr: "Jardinage", slug: "j" }],
    ["slug longer than 64", { name_fr: "Jardinage", slug: "j".repeat(65) }],
    ["uppercase slug", { name_fr: "Jardinage", slug: "Jardinage" }],
    ["slug with underscore", { name_fr: "Jardinage", slug: "jardin_age" }],
    ["slug with a leading hyphen", { name_fr: "Jardinage", slug: "-jardinage" }],
    ["slug with a trailing hyphen", { name_fr: "Jardinage", slug: "jardinage-" }],
    ["slug with consecutive hyphens", { name_fr: "Jardinage", slug: "jardin--age" }],
    ["slug with a space", { name_fr: "Jardinage", slug: "jardin age" }],
    ["negative sort order", { name_fr: "Jardinage", slug: "jardinage", sort_order: -1 }],
    [
      "sort order above the maximum",
      { name_fr: "Jardinage", slug: "jardinage", sort_order: 1_000_001 },
    ],
    ["non-integer sort order", { name_fr: "Jardinage", slug: "jardinage", sort_order: 1.5 }],
  ];

  it.each(invalidCreateBodies)("rejects an invalid create body: %s", async (_label, body) => {
    const session = adminSession();
    await expectError(await postCategory(session, body), 422, "VALIDATION_ERROR");
  });

  it("rejects a duplicate slug with 409 CONFLICT", async () => {
    const session = adminSession();
    const first = await postCategory(session, {
      name_fr: "Jardinage",
      slug: "jardinage",
    });
    expect(first.status).toBe(201);

    await expectError(
      await postCategory(session, { name_fr: "Autre jardinage", slug: "jardinage" }),
      409,
      "CONFLICT",
    );
    expect((await listCategories()).data.filter((item) => item.slug === "jardinage")).toHaveLength(
      1,
    );
  });
});

describe("PATCH /api/v1/admin/categories/:id", () => {
  it("updates name, slug, and sort_order partially", async () => {
    const session = adminSession();
    const created = await postCategory(session, {
      name_fr: "Jardinage",
      slug: "jardinage",
      sort_order: 55,
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as CategoryBody;

    const renamed = await patchCategory(session, createdBody.data.id, {
      name_fr: "Jardinage et extérieur",
    });
    expect(renamed.status).toBe(200);
    const renamedBody = (await renamed.json()) as CategoryBody;
    expectCategoryShape(renamedBody);
    expect(renamedBody.data).toMatchObject({
      id: createdBody.data.id,
      slug: "jardinage",
      name_fr: "Jardinage et extérieur",
      sort_order: 55,
    });

    const reslugged = await patchCategory(session, createdBody.data.id, {
      slug: "jardinage-exterieur",
    });
    expect(reslugged.status).toBe(200);
    const resluggedBody = (await reslugged.json()) as CategoryBody;
    expect(resluggedBody.data).toMatchObject({
      id: createdBody.data.id,
      slug: "jardinage-exterieur",
      name_fr: "Jardinage et extérieur",
      sort_order: 55,
    });

    const reordered = await patchCategory(session, createdBody.data.id, { sort_order: 75 });
    expect(reordered.status).toBe(200);
    const reorderedBody = (await reordered.json()) as CategoryBody;
    expect(reorderedBody.data).toMatchObject({
      id: createdBody.data.id,
      slug: "jardinage-exterieur",
      name_fr: "Jardinage et extérieur",
      sort_order: 75,
    });

    expect(readCategory(createdBody.data.id)).toMatchObject({
      slug: "jardinage-exterieur",
      nameFr: "Jardinage et extérieur",
      sortOrder: 75,
    });
  });

  it("rejects an empty body with 422 VALIDATION_ERROR", async () => {
    const session = adminSession();
    const category = createCategory(harness.client, { slug: "a-modifier" });

    await expectError(await patchCategory(session, category.id, {}), 422, "VALIDATION_ERROR");
  });

  const invalidPatchBodies: ReadonlyArray<readonly [string, unknown]> = [
    ["name shorter than 2 after trim", { name_fr: " A " }],
    ["name longer than 80", { name_fr: "x".repeat(81) }],
    ["uppercase slug", { slug: "Slug-Invalide" }],
    ["negative sort order", { sort_order: -1 }],
    ["sort order above the maximum", { sort_order: 1_000_001 }],
    ["non-integer sort order", { sort_order: 1.5 }],
  ];

  it.each(invalidPatchBodies)("rejects an invalid patch body: %s", async (_label, body) => {
    const session = adminSession();
    const category = createCategory(harness.client, {
      slug: "categorie-a-modifier",
      nameFr: "Catégorie à modifier",
      sortOrder: 33,
    });

    await expectError(await patchCategory(session, category.id, body), 422, "VALIDATION_ERROR");
    expect(readCategory(category.id)).toMatchObject({
      slug: "categorie-a-modifier",
      nameFr: "Catégorie à modifier",
      sortOrder: 33,
    });
  });

  it("rejects a duplicate slug with 409 CONFLICT", async () => {
    const session = adminSession();
    createCategory(harness.client, { slug: "categorie-a", nameFr: "Catégorie A" });
    const second = createCategory(harness.client, {
      slug: "categorie-b",
      nameFr: "Catégorie B",
    });

    await expectError(
      await patchCategory(session, second.id, { slug: "categorie-a" }),
      409,
      "CONFLICT",
    );
    expect(readCategory(second.id)?.slug).toBe("categorie-b");
  });

  it("returns 404 NOT_FOUND for an unknown category id", async () => {
    const session = adminSession();
    await expectError(
      await patchCategory(session, "cat_missing", { name_fr: "Introuvable" }),
      404,
      "NOT_FOUND",
    );
  });
});

describe("DELETE /api/v1/admin/categories/:id", () => {
  it("deletes an unused category with an empty 204 response", async () => {
    const session = adminSession();
    const created = await postCategory(session, {
      name_fr: "Jardinage",
      slug: "jardinage",
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as CategoryBody;

    const response = await deleteCategory(session, createdBody.data.id);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    expect(readCategory(createdBody.data.id)).toBeUndefined();
    expect((await listCategories()).data.some((item) => item.id === createdBody.data.id)).toBe(
      false,
    );
  });

  it("rejects deletion with 409 CONFLICT when a listing references the category", async () => {
    const session = adminSession();
    const seller = createKycUser(harness.client);
    const category = createCategory(harness.client, {
      slug: "categorie-utilisee",
      nameFr: "Catégorie utilisée",
    });
    const listing = createListing(harness.client, { seller, category });

    await expectError(await deleteCategory(session, category.id), 409, "CONFLICT");
    expect(readCategory(category.id)).toMatchObject({
      id: category.id,
      slug: "categorie-utilisee",
    });
    expect(listing.categoryId).toBe(category.id);
  });

  it("returns 404 NOT_FOUND for an unknown category id", async () => {
    const session = adminSession();
    await expectError(await deleteCategory(session, "cat_missing"), 404, "NOT_FOUND");
    expect(readCategory("cat_missing")).toBeUndefined();
  });
});
