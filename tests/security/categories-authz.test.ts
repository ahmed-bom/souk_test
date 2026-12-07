import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { categories } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  fetchCsrf,
  request,
  type TestHttpApp,
  UUID_RE,
} from "../helpers/index.js";

// M4-01 categories authz contract (manager-defined, docs/API.md §1.8, §5, §14,
// docs/TESTING.md §5):
// - GET /api/v1/categories stays public.
// - Admin category mutations require an admin session: anonymous -> 401 UNAUTHENTICATED,
//   authenticated buyer/seller -> 403 FORBIDDEN, admin -> allowed.
// - Missing or wrong CSRF on admin mutations -> 403 CSRF_INVALID with no data change.
//
// Tests use the real Hono app, real services, real temporary SQLite, real sessions, real
// CSRF, and the real seed. No domain, service, or database mock.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type CategoryBody = {
  data: { id: string; slug: string; name_fr: string; sort_order: number };
};

type Mutation = {
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  json?: unknown;
};

let harness: TestHttpApp;
let adminSession: AuthSessionCookies;
let buyerSession: AuthSessionCookies;
let sellerSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp();
  seedDatabase(harness.client);

  adminSession = createAuthSession(
    harness,
    createAdmin(harness.client, { email: "categories-admin@example.com" }),
  );
  buyerSession = createAuthSession(
    harness,
    createKycUser(harness.client, { email: "categories-buyer@example.com" }),
  );
  sellerSession = createAuthSession(
    harness,
    createKycUser(harness.client, { email: "categories-seller@example.com" }),
  );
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
  return body;
}

function categorySnapshot(): Array<typeof categories.$inferSelect> {
  return harness.client.db
    .select()
    .from(categories)
    .all()
    .sort((left, right) => left.id.localeCompare(right.id));
}

function mutate(
  session: AuthSessionCookies,
  method: Mutation["method"],
  path: string,
  json?: unknown,
): Promise<Response> {
  return request(harness.app, path, {
    method,
    cookies: session.cookies,
    csrf: session.csrfToken,
    ...(json === undefined ? {} : { json }),
  });
}

describe("categories public access", () => {
  it("keeps GET /api/v1/categories public", async () => {
    const response = await request(harness.app, "/api/v1/categories");
    expect(response.status).toBe(200);

    const body = (await response.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(8);
  });
});

describe("categories admin authorization", () => {
  it("returns 401 UNAUTHENTICATED to anonymous admin mutations", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };
    const before = categorySnapshot();

    await expectError(
      await request(harness.app, "/api/v1/admin/categories", {
        cookies,
        csrf: csrf.token,
        json: { name_fr: "Jardinage", slug: "jardinage" },
      }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/admin/categories/cat_mode", {
        method: "PATCH",
        cookies,
        csrf: csrf.token,
        json: { name_fr: "Mode modifié" },
      }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/admin/categories/cat_autres", {
        method: "DELETE",
        cookies,
        csrf: csrf.token,
      }),
      401,
      "UNAUTHENTICATED",
    );

    expect(categorySnapshot()).toEqual(before);
  });

  it("returns 403 FORBIDDEN to authenticated buyers and sellers", async () => {
    const before = categorySnapshot();

    for (const session of [buyerSession, sellerSession]) {
      await expectError(
        await mutate(session, "POST", "/api/v1/admin/categories", {
          name_fr: "Jardinage",
          slug: "jardinage",
        }),
        403,
        "FORBIDDEN",
      );
      await expectError(
        await mutate(session, "PATCH", "/api/v1/admin/categories/cat_mode", {
          name_fr: "Mode modifié",
        }),
        403,
        "FORBIDDEN",
      );
      await expectError(
        await mutate(session, "DELETE", "/api/v1/admin/categories/cat_autres"),
        403,
        "FORBIDDEN",
      );
    }

    expect(categorySnapshot()).toEqual(before);
  });

  it("allows an authenticated admin to create, update, and delete categories", async () => {
    const createdResponse = await mutate(adminSession, "POST", "/api/v1/admin/categories", {
      name_fr: "Jardinage",
      slug: "jardinage",
      sort_order: 55,
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as CategoryBody;

    const patchedResponse = await mutate(
      adminSession,
      "PATCH",
      `/api/v1/admin/categories/${created.data.id}`,
      { name_fr: "Jardinage et extérieur", sort_order: 60 },
    );
    expect(patchedResponse.status).toBe(200);
    const patched = (await patchedResponse.json()) as CategoryBody;
    expect(patched.data).toMatchObject({
      id: created.data.id,
      slug: "jardinage",
      name_fr: "Jardinage et extérieur",
      sort_order: 60,
    });

    const deletedResponse = await mutate(
      adminSession,
      "DELETE",
      `/api/v1/admin/categories/${created.data.id}`,
    );
    expect(deletedResponse.status).toBe(204);
    expect(await deletedResponse.text()).toBe("");
    expect(categorySnapshot().some((category) => category.id === created.data.id)).toBe(false);
  });
});

describe("categories CSRF enforcement", () => {
  it("rejects admin mutations with missing or wrong CSRF and changes nothing", async () => {
    const before = categorySnapshot();
    const mutations: Mutation[] = [
      {
        method: "POST",
        path: "/api/v1/admin/categories",
        json: { name_fr: "Jardinage", slug: "jardinage" },
      },
      {
        method: "PATCH",
        path: "/api/v1/admin/categories/cat_mode",
        json: { name_fr: "Mode modifié" },
      },
      { method: "DELETE", path: "/api/v1/admin/categories/cat_autres" },
    ];

    for (const mutation of mutations) {
      await expectError(
        await request(harness.app, mutation.path, {
          method: mutation.method,
          cookies: adminSession.cookies,
          ...(mutation.json === undefined ? {} : { json: mutation.json }),
        }),
        403,
        "CSRF_INVALID",
      );

      await expectError(
        await request(harness.app, mutation.path, {
          method: mutation.method,
          cookies: adminSession.cookies,
          csrf: "not-the-session-csrf-token",
          ...(mutation.json === undefined ? {} : { json: mutation.json }),
        }),
        403,
        "CSRF_INVALID",
      );
    }

    expect(categorySnapshot()).toEqual(before);
  });
});
